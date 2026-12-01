import Foundation
import Network
import UIKit

// Exact calls and URLSession delegate work share the main queue; completions hop back before state access.
final class WorkspaceConnections: NSObject, URLSessionWebSocketDelegate, @unchecked Sendable {
  private final class Connection: @unchecked Sendable {
    let id: String
    let generation: Int
    let attempt: Int
    let origin: URL
    var token: String
    var descriptorTask: URLSessionDataTask?
    var ticket: URLSessionDataTask?
    var socket: URLSessionWebSocketTask?
    var opened = false
    var ended = false
    var receiving = false
    var sending = false
    var backpressured = false
    var recoverable = false
    var permanentFailure = false
    var recoveryAvailable = false
    var recoveryRequested = false
    var retryAttempt = 0
    var retryAfterLiveLoss = false
    var connectStartedAt: Date?
    var openedAt: Date?
    var retryWorkItem: DispatchWorkItem?
    var openTimeoutWorkItem: DispatchWorkItem?
    var stabilityWorkItem: DispatchWorkItem?
    var heartbeatWorkItem: DispatchWorkItem?
    var heartbeatTimeout: DispatchWorkItem?
    var probe: UUID?
    var probeTimeout: DispatchWorkItem?
    var pendingFrame = ""
    var outgoing: [String] = []
    var outgoingBytes = 0

    init(id: String, generation: Int, attempt: Int, origin: URL, token: String) {
      self.id = id
      self.generation = generation
      self.attempt = attempt
      self.origin = origin
      self.token = token
    }

    func stop() {
      ended = true
      opened = false
      backpressured = false
      cancelProbe()
      retryWorkItem?.cancel()
      retryWorkItem = nil
      openTimeoutWorkItem?.cancel()
      openTimeoutWorkItem = nil
      stabilityWorkItem?.cancel()
      stabilityWorkItem = nil
      cancelHeartbeat()
      descriptorTask?.cancel()
      descriptorTask = nil
      ticket?.cancel()
      ticket = nil
      socket?.cancel(with: .goingAway, reason: nil)
      socket = nil
      pendingFrame.removeAll(keepingCapacity: false)
      outgoing.removeAll()
      outgoingBytes = 0
    }

    func cancelProbe() {
      probe = nil
      probeTimeout?.cancel()
      probeTimeout = nil
    }

    func cancelHeartbeat() {
      heartbeatWorkItem?.cancel()
      heartbeatWorkItem = nil
      heartbeatTimeout?.cancel()
      heartbeatTimeout = nil
    }
  }

  private let changed: () -> Void
  private final class Receipt {
    var reply: ExactReply?
    var finished = false
  }
  private var receipts: [String: Receipt] = [:]
  private var connections: [String: Connection] = [:]
  private var events: [[String: Any]] = []
  private var bufferedBytes = 0
  private var nextAttempt = 0
  private var owner: String?
  private var session: URLSession?
  private var lifecycleObservers: [NSObjectProtocol] = []
  private var pathMonitor: NWPathMonitor?
  private let pathQueue = DispatchQueue(label: "com.exact.t3code.connections.network")
  private var networkOnline = true
  private var networkSignature: String?
  private var active = true
  private var backgroundTaskId: UIBackgroundTaskIdentifier = .invalid
  private var backgroundGraceWorkItem: DispatchWorkItem?
  private let maximumMessageBytes = 128 * 1024 * 1024
  private let backpressureBytes = 16 * 1024 * 1024
  private let maximumOutgoingBytes = 8 * 1024 * 1024
  private let maximumOutgoingFrames = 1024
  private let framePartPrefix: Character = "\u{001E}"

  init(changed: @escaping () -> Void) {
    self.changed = changed
    super.init()
    lifecycleObservers = [
      NotificationCenter.default.addObserver(forName: UIApplication.willEnterForegroundNotification, object: nil, queue: .main) { [weak self] _ in
        self?.becameActive()
      },
      NotificationCenter.default.addObserver(forName: UIApplication.didBecomeActiveNotification, object: nil, queue: .main) { [weak self] _ in
        self?.becameActive()
      },
      NotificationCenter.default.addObserver(forName: UIApplication.didEnterBackgroundNotification, object: nil, queue: .main) { [weak self] _ in
        self?.enteredBackground()
      },
    ]
    startNetworkMonitor()
  }

  private func startNetworkMonitor() {
    let monitor = NWPathMonitor()
    monitor.pathUpdateHandler = { [weak self] path in
      let online = path.status == .satisfied
      var kinds: [String] = []
      if path.usesInterfaceType(.wifi) { kinds.append("wifi") }
      if path.usesInterfaceType(.cellular) { kinds.append("cell") }
      if path.usesInterfaceType(.wiredEthernet) { kinds.append("eth") }
      if path.usesInterfaceType(.other) { kinds.append("other") }
      let signature = "\(online ? "on" : "off"):\(kinds.joined(separator: ",")):\(path.isExpensive ? "exp" : "std")"
      DispatchQueue.main.async { [weak self] in
        self?.handleNetworkUpdate(online: online, signature: signature)
      }
    }
    pathMonitor = monitor
    monitor.start(queue: pathQueue)
  }

  private func handleNetworkUpdate(online: Bool, signature: String) {
    let previousOnline = networkOnline
    let previousSignature = networkSignature
    networkOnline = online
    networkSignature = signature
    guard previousSignature != nil else {
      if !online { changed() }
      return
    }
    if !online {
      for connection in connections.values where !connection.ended {
        connection.retryWorkItem?.cancel()
        connection.retryWorkItem = nil
        finish(
          connection,
          reason: "You are offline",
          recoverable: true,
          failureKind: "offline",
          detail: "network path unsatisfied"
        )
      }
      changed()
      return
    }
    let pathChanged = previousSignature != signature
    if !previousOnline || pathChanged {
      var wokeAny = false
      for connection in connections.values {
        if connection.ended {
          if !connection.permanentFailure && active {
            connection.retryAttempt = 0
            connection.recoverable = true
            connection.recoveryAvailable = false
            connection.recoveryRequested = true
            wokeAny = true
          }
        } else if !connection.opened {
          if connection.retryWorkItem != nil {
            connection.retryWorkItem?.cancel()
            connection.retryWorkItem = nil
            connection.retryAttempt = 0
            connect(connection)
          } else if !previousOnline {
            // Restart any stalled handshake immediately now that network is back.
            finish(
              connection,
              reason: "Reconnecting",
              recoverable: true,
              failureKind: "network",
              detail: "network restored during handshake"
            )
          }
        } else if connection.opened, let socket = connection.socket, pathChanged {
          probeResume(connection, socket: socket)
        }
      }
      if wokeAny || !previousOnline { changed() }
    }
  }

  func call(_ request: [String: Any]) throws -> [String: Any] {
    switch request["op"] as? String {
    case "connections.sync":
      let reconcile = (request["reconcile"] as? Bool) ?? true
      if reconcile {
        if let requestedOwner = request["owner"] as? String {
          if owner == nil || requestedOwner != owner {
            if owner != nil {
              NSLog("WorkspaceConnections: JS runtime owner reset; recreating %d connections", connections.count)
              for connection in connections.values { connection.stop() }
              connections.removeAll()
              events.removeAll(keepingCapacity: true)
              bufferedBytes = 0
            }
            owner = UUID().uuidString
          }
        }
        guard let desired = request["connections"] as? [[String: Any]] else {
          throw ExactNativeRefusal("Connections are required.")
        }
        var inputs: [(String, Int, URL, String)] = []
        var seen = Set<String>()
        for entry in desired {
          guard let id = entry["id"] as? String, !id.isEmpty,
                let generation = entry["generation"] as? Int, generation > 0 else {
            continue
          }
          if seen.contains(id) { continue }
          seen.insert(id)
          guard let text = entry["origin"] as? String,
                let parts = URLComponents(string: text),
                ["http", "https"].contains(parts.scheme ?? ""),
                parts.host?.isEmpty == false, parts.user == nil, parts.password == nil,
                parts.query == nil, parts.fragment == nil,
                parts.path.isEmpty || parts.path == "/", let origin = parts.url,
                let token = entry["token"] as? String, !token.isEmpty else {
            connections.removeValue(forKey: id)?.stop()
            events.append([
              "id": id,
              "generation": generation,
              "attempt": 0,
              "type": "close",
              "data": "",
              "reason": "A connection requires an HTTP origin and a pairing credential.",
              "recoverable": false,
              "failureKind": "auth",
              "retryAttempt": 0,
              "detail": "invalid origin or missing token",
            ])
            continue
          }
          inputs.append((id, generation, origin, token))
        }
        let ids = Set(inputs.map { $0.0 })
        for id in Array(connections.keys) where !ids.contains(id) {
          connections.removeValue(forKey: id)?.stop()
        }
        for (id, generation, origin, token) in inputs {
          if let existing = connections[id], existing.generation == generation, existing.origin == origin,
             existing.token == token, !existing.recoveryRequested { continue }
          let previous = connections[id]
          let sameSpec = previous?.generation == generation && previous?.origin == origin && previous?.token == token
          let preservingRetry = sameSpec && previous?.recoveryRequested == true
          let delay = preservingRetry ? previous.map(retryDelay(for:)) ?? 0 : 0
          previous?.stop()
          nextAttempt += 1
          let connection = Connection(id: id, generation: generation, attempt: nextAttempt, origin: origin, token: token)
          if preservingRetry, let previous {
            connection.retryAttempt = previous.retryAttempt
            connection.retryAfterLiveLoss = previous.retryAfterLiveLoss
          }
          connection.recoveryAvailable = active
          connections[id] = connection
          if !networkOnline {
            finish(
              connection,
              reason: "You are offline",
              recoverable: true,
              failureKind: "offline",
              detail: "network path unsatisfied"
            )
          } else {
            connect(connection, delay: delay)
          }
        }
      }
      let drained = events.filter { event in
        guard let id = event["id"] as? String, let generation = event["generation"] as? Int else { return false }
        if let activeConnection = connections[id] {
          return activeConnection.generation == generation
        }
        return event["attempt"] as? Int == 0
      }
      events.removeAll(keepingCapacity: true)
      bufferedBytes = 0
      for connection in connections.values {
        let wasBackpressured = connection.backpressured
        connection.backpressured = false
        if wasBackpressured, active, connection.opened {
          scheduleHeartbeat(connection)
        }
        receive(connection)
      }
      var reply: [String: Any] = ["events": drained, "networkOnline": networkOnline]
      if let owner { reply["owner"] = owner }
      return reply
    case "connections.send":
      let connection = try connection(request)
      if let attempt = request["attempt"] as? Int, attempt != connection.attempt {
        return [:]
      }
      guard connection.opened, !connection.ended, let data = request["data"] as? String else {
        throw ExactNativeRefusal("This environment is disconnected.")
      }
      let bytes = data.utf8.count
      guard bytes <= maximumOutgoingBytes - connection.outgoingBytes, connection.outgoing.count < maximumOutgoingFrames else {
        throw ExactNativeRefusal("The connection is busy. Try sending again.")
      }
      enqueueOutgoing(connection, frame: data)
      return [:]
    case "connections.close":
      if let connection = try? connection(request) {
        if let attempt = request["attempt"] as? Int, attempt != connection.attempt {
          return [:]
        }
        let recoverable = (request["recoverable"] as? Bool) ?? false
        let reason = (request["reason"] as? String).flatMap { $0.isEmpty ? nil : $0 } ?? "Disconnected"
        let failureKind = (request["failureKind"] as? String) ?? (recoverable ? "server" : "")
        if !recoverable {
          connection.recoveryAvailable = false
          connection.recoveryRequested = false
          connection.recoverable = false
          connection.permanentFailure = true
        }
        finish(
          connection,
          reason: reason,
          recoverable: recoverable,
          permanent: !recoverable,
          failureKind: failureKind,
          detail: recoverable ? "stream recovery requested" : "client requested close"
        )
      }
      return [:]
    case "connections.finish":
      let (id, receipt) = try receipt(request)
      if let reply = receipt.reply {
        receipts.removeValue(forKey: id)
        reply.send([:])
      } else {
        receipt.finished = true
      }
      return [:]
    default:
      throw ExactNativeRefusal("Unknown connection operation.")
    }
  }

  func later(_ request: [String: Any], reply: ExactReply) {
    guard request["op"] as? String == "connections.wait" else {
      reply.fail("Unknown connection operation.")
      return
    }
    do {
      let (id, receipt) = try receipt(request)
      if receipt.finished {
        receipts.removeValue(forKey: id)
        reply.send([:])
      } else if receipt.reply == nil {
        receipt.reply = reply
      } else {
        reply.fail("This connection reply is already awaited.")
      }
    } catch {
      reply.fail("Too many connection replies are pending.")
    }
  }

  private func receipt(_ request: [String: Any]) throws -> (String, Receipt) {
    guard let id = request["receipt"] as? String, UUID(uuidString: id) != nil else {
      throw ExactNativeRefusal("A connection reply identity is required.")
    }
    if let receipt = receipts[id] { return (id, receipt) }
    guard receipts.count < 64 else { throw ExactNativeRefusal("Too many connection replies are pending.") }
    let receipt = Receipt()
    receipts[id] = receipt
    return (id, receipt)
  }

  func destroy() {
    endBackgroundGrace()
    pathMonitor?.cancel()
    pathMonitor = nil
    lifecycleObservers.forEach(NotificationCenter.default.removeObserver)
    lifecycleObservers.removeAll()
    for receipt in receipts.values { receipt.reply?.fail("The connection session ended.") }
    receipts.removeAll()
    for connection in connections.values { connection.stop() }
    connections.removeAll()
    events.removeAll()
    bufferedBytes = 0
    owner = nil
    session?.invalidateAndCancel()
    session = nil
  }

  private func endBackgroundGrace() {
    backgroundGraceWorkItem?.cancel()
    backgroundGraceWorkItem = nil
    if backgroundTaskId != .invalid {
      let task = backgroundTaskId
      backgroundTaskId = .invalid
      UIApplication.shared.endBackgroundTask(task)
    }
  }

  private func enteredBackground() {
    endBackgroundGrace()
    let suspend: () -> Void = { [weak self] in
      guard let self else { return }
      self.active = false
      for connection in self.connections.values {
        connection.recoveryAvailable = false
        connection.recoveryRequested = false
        connection.retryWorkItem?.cancel()
        connection.retryWorkItem = nil
        connection.cancelProbe()
        connection.cancelHeartbeat()
      }
      self.endBackgroundGrace()
    }
    // Grant a 15s grace window in the background so brief app switches do not immediately tear down active turns.
    backgroundTaskId = UIApplication.shared.beginBackgroundTask(withName: "t3-connections-grace") {
      DispatchQueue.main.async { suspend() }
    }
    let work = DispatchWorkItem { suspend() }
    backgroundGraceWorkItem = work
    DispatchQueue.main.asyncAfter(deadline: .now() + 15, execute: work)
  }

  private func becameActive() {
    endBackgroundGrace()
    let wasInactive = !active
    active = true
    guard networkOnline else { return }
    let now = Date()
    for connection in connections.values {
      connection.recoveryAvailable = true
      if connection.ended {
        if !connection.permanentFailure {
          connection.retryAttempt = 0
          connection.recoverable = true
          connection.recoveryAvailable = false
          connection.recoveryRequested = true
          changed()
        }
      } else if !connection.opened {
        let stalledHandshake = (connection.descriptorTask != nil || connection.ticket != nil || connection.socket != nil)
          && connection.connectStartedAt.map { now.timeIntervalSince($0) > 5 } == true
        if stalledHandshake {
          connection.retryAttempt = 0
          finish(
            connection,
            reason: "Reconnecting",
            recoverable: true,
            failureKind: "timeout",
            detail: "stalled handshake on foreground"
          )
        } else if connection.descriptorTask == nil && connection.ticket == nil && connection.socket == nil {
          connection.retryWorkItem?.cancel()
          connection.retryWorkItem = nil
          connection.retryAttempt = 0
          connect(connection)
        }
      } else if connection.opened, let socket = connection.socket, wasInactive {
        if !connection.backpressured { receive(connection) }
        probeResume(connection, socket: socket)
      }
    }
  }

  private func probeResume(_ connection: Connection, socket: URLSessionWebSocketTask) {
    connection.cancelProbe()
    let probe = UUID()
    connection.probe = probe
    let timeout = DispatchWorkItem { [weak self, weak connection] in
      guard let self, let connection, self.current(connection), connection.probe == probe else { return }
      self.finish(
        connection,
        reason: "The connection did not answer after resuming.",
        recoverable: true,
        failureKind: "timeout",
        detail: "resume ping timeout (1.5s)"
      )
    }
    connection.probeTimeout = timeout
    DispatchQueue.main.asyncAfter(deadline: .now() + 1.5, execute: timeout)
    socket.sendPing { [weak self, weak connection] error in
      DispatchQueue.main.async {
        guard let self, let connection, self.current(connection), connection.probe == probe else { return }
        connection.cancelProbe()
        if let error {
          self.finish(
            connection,
            reason: "Disconnected. Reconnect to continue.",
            recoverable: self.transient(error, socket: socket),
            failureKind: "network",
            detail: "resume ping error: \(self.describe(error, socket: socket))"
          )
        } else if !connection.backpressured {
          self.scheduleHeartbeat(connection)
        }
      }
    }
  }

  private func connection(_ request: [String: Any]) throws -> Connection {
    guard let id = request["id"] as? String, let generation = request["generation"] as? Int,
          let connection = connections[id], connection.generation == generation else {
      throw ExactNativeRefusal("This environment is disconnected.")
    }
    return connection
  }

  private func retryDelay(for connection: Connection) -> TimeInterval {
    guard connection.retryAttempt > 0 else { return 0 }
    if connection.retryAfterLiveLoss && connection.retryAttempt == 1 {
      return 0.25 * Double.random(in: 0.5...1.0)
    }
    let exponent = Double(min(max(0, connection.retryAttempt - 1), 18))
    let ceiling = min(300, 1.0 * pow(2, exponent))
    return ceiling * Double.random(in: 0.5...1.0)
  }

  private func connect(_ connection: Connection, delay: TimeInterval = 0) {
    guard current(connection) else { return }
    let start = DispatchWorkItem { [weak self, weak connection] in
      guard let self, let connection, self.current(connection) else { return }
      connection.retryWorkItem = nil
      connection.connectStartedAt = Date()
      self.verifyEnvironmentDescriptor(connection)
    }
    connection.retryWorkItem = start
    if delay > 0 {
      DispatchQueue.main.asyncAfter(deadline: .now() + delay, execute: start)
    } else {
      start.perform()
    }
  }

  private func ensureSession() -> URLSession {
    if let existing = session { return existing }
    let configuration = URLSessionConfiguration.default
    configuration.protocolClasses = []
    let created = URLSession(configuration: configuration, delegate: self, delegateQueue: .main)
    session = created
    return created
  }

  private func serverErrorMessage(from data: Data?) -> String? {
    guard let data, data.count <= 64 * 1024,
          let json = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else {
      return nil
    }
    for key in ["message", "error"] {
      if let text = json[key] as? String {
        let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
        if !trimmed.isEmpty { return trimmed }
      }
    }
    return nil
  }

  private func verifyEnvironmentDescriptor(_ connection: Connection) {
    let urlSession = ensureSession()
    var request = URLRequest(url: connection.origin.appendingPathComponent(".well-known/t3/environment"))
    request.httpMethod = "GET"
    request.timeoutInterval = 10
    let task = urlSession.dataTask(with: request) { [weak self, weak connection] data, response, error in
      DispatchQueue.main.async {
        guard let self, let connection, self.current(connection) else { return }
        connection.descriptorTask = nil
        if let error {
          self.finish(
            connection,
            reason: "Could not reach the environment.",
            recoverable: self.transient(error),
            failureKind: self.networkOnline ? "network" : "offline",
            detail: "descriptor error: \(self.describe(error))"
          )
          return
        }
        guard let http = response as? HTTPURLResponse else {
          self.finish(
            connection,
            reason: "Could not connect to the environment.",
            recoverable: true,
            failureKind: "network",
            detail: "descriptor missing HTTP response"
          )
          return
        }
        if http.statusCode == 200, let data, data.count <= 64 * 1024,
           let json = try? JSONSerialization.jsonObject(with: data) as? [String: Any] {
          if let reportedId = json["environmentId"] as? String, !reportedId.isEmpty, reportedId != connection.id {
            self.finish(
              connection,
              reason: "This address belongs to a different environment.",
              recoverable: false,
              permanent: true,
              failureKind: "mismatch",
              detail: "environmentId mismatch expected=\(connection.id) got=\(reportedId)"
            )
            return
          }
          if let protocolVersion = json["orchestrationProtocolVersion"] as? Int, protocolVersion != 2 {
            self.finish(
              connection,
              reason: "This server uses an unsupported T3 Code protocol. Update the client and server before connecting.",
              recoverable: false,
              permanent: true,
              failureKind: "unsupported",
              detail: "orchestrationProtocolVersion=\(protocolVersion)"
            )
            return
          }
          self.startTicket(connection, path: "api/auth/websocket-ticket/rpc", allowFallback: true)
          return
        }
        if http.statusCode == 404 {
          // Older servers without /.well-known/t3/environment still verify environmentId on subscribeServerConfig.
          self.startTicket(connection, path: "api/auth/websocket-ticket/rpc", allowFallback: true)
          return
        }
        let message = self.serverErrorMessage(from: data) ?? "Could not connect to the environment."
        let retryable = http.statusCode == 408 || http.statusCode == 429 || (500...599).contains(http.statusCode)
        self.finish(
          connection,
          reason: message,
          recoverable: retryable,
          permanent: !retryable,
          failureKind: retryable ? "server" : "unsupported",
          detail: "descriptor HTTP \(http.statusCode)",
          httpStatus: http.statusCode
        )
      }
    }
    connection.descriptorTask = task
    task.resume()
  }

  private func startTicket(_ connection: Connection, path: String, allowFallback: Bool) {
    let urlSession = ensureSession()
    var request = URLRequest(url: connection.origin.appendingPathComponent(path))
    request.httpMethod = "POST"
    request.setValue("Bearer \(connection.token)", forHTTPHeaderField: "Authorization")
    request.timeoutInterval = 20
    let task = urlSession.dataTask(with: request) { [weak self, weak connection] data, response, error in
      DispatchQueue.main.async {
        guard let self, let connection, self.current(connection) else { return }
        connection.ticket = nil
        if let error {
          self.finish(
            connection,
            reason: "Could not connect to the environment.",
            recoverable: self.transient(error),
            failureKind: self.networkOnline ? "network" : "offline",
            detail: "ticket error: \(self.describe(error))"
          )
          return
        }
        guard let http = response as? HTTPURLResponse else {
          self.finish(
            connection,
            reason: "Could not connect to the environment.",
            recoverable: true,
            failureKind: "network",
            detail: "ticket missing HTTP response"
          )
          return
        }
        if http.statusCode == 404 && allowFallback {
          self.startTicket(connection, path: "api/auth/websocket-ticket", allowFallback: false)
          return
        }
        guard http.statusCode == 200, let data, data.count <= 64 * 1024,
              let json = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
              let ticket = json["ticket"] as? String, !ticket.isEmpty else {
          let serverMessage = self.serverErrorMessage(from: data)
          let authFailure = http.statusCode == 401 || http.statusCode == 403
          let reason = authFailure
            ? (serverMessage ?? "Pairing required")
            : (serverMessage ?? "Could not connect to the environment.")
          let retryable = http.statusCode == 408 || http.statusCode == 429 || (500...599).contains(http.statusCode)
          self.finish(
            connection,
            reason: reason,
            recoverable: retryable,
            permanent: authFailure,
            failureKind: authFailure ? "auth" : "server",
            detail: "ticket HTTP \(http.statusCode)",
            httpStatus: http.statusCode
          )
          return
        }
        guard var url = URLComponents(url: connection.origin, resolvingAgainstBaseURL: false) else {
          self.finish(
            connection,
            reason: "Invalid environment URL.",
            recoverable: false,
            permanent: true,
            failureKind: "auth",
            detail: "invalid origin components"
          )
          return
        }
        url.scheme = url.scheme == "https" ? "wss" : "ws"
        url.path = "/ws"
        url.queryItems = [
          URLQueryItem(name: "wsTicket", value: ticket),
          URLQueryItem(name: "orchestrationProtocol", value: "2"),
          URLQueryItem(name: "frameParts", value: "1"),
        ]
        guard let wsURL = url.url else {
          self.finish(
            connection,
            reason: "Invalid WebSocket URL.",
            recoverable: false,
            permanent: true,
            failureKind: "auth",
            detail: "failed to construct ws URL"
          )
          return
        }
        var wsRequest = URLRequest(url: wsURL)
        wsRequest.setValue("2", forHTTPHeaderField: "x-t3-orchestration-protocol")
        let socket = urlSession.webSocketTask(with: wsRequest)
        socket.maximumMessageSize = self.maximumMessageBytes
        connection.socket = socket
        let openTimeout = DispatchWorkItem { [weak self, weak connection] in
          guard let self, let connection, self.current(connection), !connection.opened else { return }
          connection.openTimeoutWorkItem = nil
          self.finish(
            connection,
            reason: "Connection timed out.",
            recoverable: true,
            failureKind: "timeout",
            detail: "websocket open timeout after 15s"
          )
        }
        connection.openTimeoutWorkItem?.cancel()
        connection.openTimeoutWorkItem = openTimeout
        DispatchQueue.main.asyncAfter(deadline: .now() + 15, execute: openTimeout)
        socket.resume()
      }
    }
    connection.ticket = task
    task.resume()
  }

  private func scheduleHeartbeat(_ connection: Connection) {
    guard active, current(connection), connection.opened, !connection.backpressured,
          connection.socket != nil else { return }
    connection.heartbeatWorkItem?.cancel()
    let heartbeat = DispatchWorkItem { [weak self, weak connection] in
      guard let self, let connection, self.active, self.current(connection), connection.opened,
            !connection.backpressured, connection.socket != nil else { return }
      connection.heartbeatWorkItem = nil
      connection.heartbeatTimeout?.cancel()
      let timeout = DispatchWorkItem { [weak self, weak connection] in
        guard let self, let connection, self.current(connection), connection.opened else { return }
        connection.heartbeatTimeout = nil
        self.finish(
          connection,
          reason: "The environment stopped responding.",
          recoverable: true,
          failureKind: "timeout",
          detail: "protocol ping timeout after 15s"
        )
      }
      connection.heartbeatTimeout = timeout
      DispatchQueue.main.asyncAfter(deadline: .now() + 15, execute: timeout)
      // Serialize protocol Ping through the outgoing queue so it never races with regular RPC frames.
      self.enqueueOutgoing(connection, frame: "{\"_tag\":\"Ping\"}")
    }
    connection.heartbeatWorkItem = heartbeat
    DispatchQueue.main.asyncAfter(deadline: .now() + 10, execute: heartbeat)
  }

  private func heartbeatFrameReceived(_ connection: Connection) {
    connection.heartbeatTimeout?.cancel()
    connection.heartbeatTimeout = nil
    scheduleHeartbeat(connection)
  }

  private func current(_ connection: Connection) -> Bool {
    connections[connection.id] === connection && !connection.ended
  }

  private func enqueue(
    _ connection: Connection,
    type: String,
    data: String = "",
    reason: String = "",
    recoverable: Bool = false,
    failureKind: String = "",
    detail: String = "",
    httpStatus: Int = 0,
    closeCode: Int = 0
  ) {
    let wasEmpty = events.isEmpty
    var event: [String: Any] = [
      "id": connection.id,
      "generation": connection.generation,
      "attempt": connection.attempt,
      "type": type,
      "data": data,
      "reason": reason,
    ]
    if type == "close" {
      event["recoverable"] = recoverable
      event["retryAttempt"] = connection.retryAttempt
      event["failureKind"] = failureKind
      event["detail"] = detail
      if httpStatus > 0 { event["httpStatus"] = httpStatus }
      if closeCode > 0 { event["closeCode"] = closeCode }
    }
    events.append(event)
    bufferedBytes += data.utf8.count
    if wasEmpty { changed() }
  }

  private func transientClose(_ code: URLSessionWebSocketTask.CloseCode) -> Bool {
    // Normal closure (1000), going away (1001), no status (1005), abnormal (1006),
    // internal error (1011), and IANA restart/overload/bad-gateway codes (1012-1014).
    [.normalClosure, .goingAway, .noStatusReceived, .abnormalClosure, .internalServerError].contains(code)
      || [1012, 1013, 1014].contains(code.rawValue)
  }

  private func transient(_ error: Error, socket: URLSessionWebSocketTask? = nil) -> Bool {
    if let socket {
      if let response = socket.response as? HTTPURLResponse {
        if response.statusCode == 408 || response.statusCode == 429 || (500...599).contains(response.statusCode) {
          return true
        }
        if (400...499).contains(response.statusCode) { return false }
      }
      if transientClose(socket.closeCode) { return true }
      if socket.closeCode != .invalid { return false }
    }
    if let urlError = error as? URLError {
      return [
        .timedOut, .cannotFindHost, .cannotConnectToHost, .networkConnectionLost,
        .dnsLookupFailed, .notConnectedToInternet, .internationalRoamingOff,
        .dataNotAllowed, .backgroundSessionWasDisconnected,
        .cannotLoadFromNetwork, .badServerResponse, .zeroByteResource,
        .secureConnectionFailed, .callIsActive,
      ].contains(urlError.code)
    }
    let nsError = error as NSError
    if nsError.domain == NSPOSIXErrorDomain {
      let code = Int32(nsError.code)
      return [
        ECONNRESET, ENOTCONN, EPIPE, ETIMEDOUT, ENETDOWN, ENETUNREACH,
        EHOSTUNREACH, EHOSTDOWN, ECONNABORTED, ECONNREFUSED,
        ENETRESET, ENOBUFS, EADDRNOTAVAIL,
      ].contains(code)
    }
    return false
  }

  private func classifyFailure(_ error: Error, socket: URLSessionWebSocketTask? = nil) -> String {
    if !networkOnline { return "offline" }
    if let response = socket?.response as? HTTPURLResponse {
      if response.statusCode == 401 || response.statusCode == 403 { return "auth" }
      if (500...599).contains(response.statusCode) { return "server" }
    }
    if let urlError = error as? URLError {
      if urlError.code == .notConnectedToInternet || urlError.code == .dataNotAllowed || urlError.code == .internationalRoamingOff {
        return "offline"
      }
      if urlError.code == .timedOut { return "timeout" }
      return "network"
    }
    return "network"
  }

  private func describe(_ error: Error, socket: URLSessionWebSocketTask? = nil) -> String {
    let nsError = error as NSError
    let close = socket.map { $0.closeCode == .invalid ? "none" : "\($0.closeCode.rawValue)" } ?? "none"
    let status = (socket?.response as? HTTPURLResponse).map { "\($0.statusCode)" } ?? "none"
    return "\(nsError.domain)(\(nsError.code)) close=\(close) http=\(status): \(nsError.localizedDescription)"
  }

  private func finish(
    _ connection: Connection,
    reason: String,
    recoverable: Bool = false,
    permanent: Bool = false,
    failureKind: String = "",
    detail: String = "",
    httpStatus: Int = 0,
    closeCode: Int = 0
  ) {
    guard current(connection) else { return }
    let liveLoss = connection.opened
    NSLog(
      "WorkspaceConnections: close id=%@ gen=%d attempt=%d opened=%@ recoverable=%@ retry=%d detail=%@",
      connection.id,
      connection.generation,
      connection.attempt,
      liveLoss ? "true" : "false",
      recoverable ? "true" : "false",
      connection.retryAttempt,
      detail.isEmpty ? reason : detail
    )
    connection.stop()
    connection.recoverable = recoverable
    connection.permanentFailure = permanent
    connection.retryAfterLiveLoss = recoverable && liveLoss
    if active && networkOnline && connection.recoveryAvailable && recoverable {
      connection.retryAttempt += 1
      connection.recoveryAvailable = false
      connection.recoveryRequested = true
    }
    enqueue(
      connection,
      type: "close",
      reason: reason,
      recoverable: recoverable && networkOnline,
      failureKind: failureKind,
      detail: detail,
      httpStatus: httpStatus,
      closeCode: closeCode
    )
  }

  private func controlTag(_ frame: String) -> String? {
    guard frame.count <= 128, frame.contains("\"_tag\""),
          let data = frame.data(using: .utf8),
          let json = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
          let tag = json["_tag"] as? String else {
      return nil
    }
    return tag
  }

  private func receive(_ connection: Connection) {
    guard current(connection), connection.opened, !connection.receiving, !connection.backpressured,
          let socket = connection.socket else { return }
    connection.receiving = true
    socket.receive { [weak self, weak connection] result in
      DispatchQueue.main.async {
        guard let self, let connection, self.current(connection) else { return }
        connection.receiving = false
        if case let .failure(error) = result {
          let closeCode = socket.closeCode == .invalid ? 0 : socket.closeCode.rawValue
          self.finish(
            connection,
            reason: self.networkOnline ? "Disconnected. Reconnect to continue." : "You are offline",
            recoverable: self.transient(error, socket: socket),
            failureKind: self.classifyFailure(error, socket: socket),
            detail: "receive error: \(self.describe(error, socket: socket))",
            closeCode: closeCode
          )
          return
        }
        guard case let .success(message) = result else { return }
        let text: String?
        switch message {
        case .string(let value): text = value
        case .data(let value): text = String(data: value, encoding: .utf8)
        @unknown default: text = nil
        }
        guard let text else {
          self.finish(connection, reason: "The environment sent an unreadable message.", failureKind: "server", detail: "non-utf8 frame")
          return
        }
        self.heartbeatFrameReceived(connection)
        if text.first == self.framePartPrefix {
          let part = text.dropFirst()
          guard connection.pendingFrame.utf8.count + part.utf8.count <= self.maximumMessageBytes else {
            self.finish(connection, reason: "The environment response exceeded this client's buffer.", failureKind: "server", detail: "split frame exceeded \(self.maximumMessageBytes) bytes")
            return
          }
          connection.pendingFrame.append(contentsOf: part)
          self.receive(connection)
          return
        }
        let whole: String
        if connection.pendingFrame.isEmpty {
          whole = text
        } else {
          guard connection.pendingFrame.utf8.count + text.utf8.count <= self.maximumMessageBytes else {
            self.finish(connection, reason: "The environment response exceeded this client's buffer.", failureKind: "server", detail: "reassembled frame exceeded \(self.maximumMessageBytes) bytes")
            return
          }
          whole = connection.pendingFrame + text
          connection.pendingFrame.removeAll(keepingCapacity: false)
        }
        guard whole.utf8.count <= self.maximumMessageBytes else {
          self.finish(connection, reason: "The environment response exceeded this client's buffer.", failureKind: "server", detail: "frame exceeded \(self.maximumMessageBytes) bytes")
          return
        }
        if let tag = self.controlTag(whole) {
          if tag == "Pong" {
            self.receive(connection)
            return
          }
          if tag == "Ping" {
            self.enqueueOutgoing(connection, frame: "{\"_tag\":\"Pong\"}")
            self.receive(connection)
            return
          }
        }
        self.enqueue(connection, type: "message", data: whole)
        if self.bufferedBytes >= self.backpressureBytes {
          connection.backpressured = true
          connection.cancelHeartbeat()
        } else {
          self.receive(connection)
        }
      }
    }
  }

  private func enqueueOutgoing(_ connection: Connection, frame: String) {
    let bytes = frame.utf8.count
    guard bytes <= maximumOutgoingBytes - connection.outgoingBytes,
          connection.outgoing.count < maximumOutgoingFrames else {
      return
    }
    connection.outgoing.append(frame)
    connection.outgoingBytes += bytes
    send(connection)
  }

  private func send(_ connection: Connection) {
    guard current(connection), !connection.sending, let data = connection.outgoing.first,
          let socket = connection.socket else { return }
    connection.sending = true
    socket.send(.string(data)) { [weak self, weak connection] error in
      DispatchQueue.main.async {
        guard let self, let connection, self.current(connection) else { return }
        connection.sending = false
        if let error {
          self.finish(
            connection,
            reason: "The connection closed before the message could be sent.",
            recoverable: self.transient(error, socket: socket),
            failureKind: self.classifyFailure(error, socket: socket),
            detail: "send error: \(self.describe(error, socket: socket))"
          )
          return
        }
        connection.outgoing.removeFirst()
        connection.outgoingBytes -= data.utf8.count
        self.send(connection)
      }
    }
  }

  func urlSession(_ session: URLSession, webSocketTask: URLSessionWebSocketTask, didOpenWithProtocol protocol: String?) {
    guard let connection = connections.values.first(where: { $0.socket === webSocketTask }), current(connection) else { return }
    NSLog("WorkspaceConnections: open id=%@ gen=%d attempt=%d", connection.id, connection.generation, connection.attempt)
    connection.openTimeoutWorkItem?.cancel()
    connection.openTimeoutWorkItem = nil
    connection.opened = true
    connection.retryAfterLiveLoss = false
    let openedAt = Date()
    connection.openedAt = openedAt
    connection.stabilityWorkItem?.cancel()
    let stable = DispatchWorkItem { [weak self, weak connection] in
      guard let self, let connection, self.current(connection), connection.opened,
            connection.openedAt == openedAt else { return }
      connection.retryAttempt = 0
      connection.stabilityWorkItem = nil
    }
    connection.stabilityWorkItem = stable
    DispatchQueue.main.asyncAfter(deadline: .now() + 30, execute: stable)
    connection.recoveryAvailable = active
    if active { scheduleHeartbeat(connection) }
    receive(connection)
    enqueue(connection, type: "open")
  }

  func urlSession(_ session: URLSession, webSocketTask: URLSessionWebSocketTask, didCloseWith closeCode: URLSessionWebSocketTask.CloseCode, reason: Data?) {
    guard let connection = connections.values.first(where: { $0.socket === webSocketTask }) else { return }
    let closeText = reason.flatMap { String(data: $0, encoding: .utf8) } ?? ""
    let recoverable = transientClose(closeCode)
    let authClose = closeCode.rawValue == 4001 || closeCode.rawValue == 4003
    finish(
      connection,
      reason: closeText.isEmpty ? "Disconnected. Reconnect to continue." : closeText,
      recoverable: recoverable && !authClose,
      permanent: authClose,
      failureKind: authClose ? "auth" : "server",
      detail: "didClose code=\(closeCode.rawValue) reason=\(closeText)",
      closeCode: closeCode.rawValue
    )
  }

  func urlSession(_ session: URLSession, task: URLSessionTask, didCompleteWithError error: Error?) {
    guard let error, let connection = connections.values.first(where: { $0.socket === task }) else { return }
    let httpStatus = (connection.socket?.response as? HTTPURLResponse)?.statusCode ?? 0
    let authError = httpStatus == 401 || httpStatus == 403
    finish(
      connection,
      reason: authError ? "Pairing required" : "Could not connect to the environment.",
      recoverable: !authError && transient(error, socket: connection.socket),
      permanent: authError,
      failureKind: classifyFailure(error, socket: connection.socket),
      detail: "didComplete error: \(describe(error, socket: connection.socket))",
      httpStatus: httpStatus
    )
  }

  func urlSession(_ session: URLSession, task: URLSessionTask, willPerformHTTPRedirection response: HTTPURLResponse, newRequest request: URLRequest, completionHandler: @escaping (URLRequest?) -> Void) {
    completionHandler(nil)
  }
}
