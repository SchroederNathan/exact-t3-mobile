import Foundation
import Network
import UIKit

// Exact calls and URLSession delegate work share the main queue; completions hop back before state access.
final class WorkspaceConnections: NSObject, URLSessionWebSocketDelegate, @unchecked Sendable {
  private enum ProbeReason {
    case shortResume
    case longResume
    case networkChanged
    case networkOffline
    case manualRetry
  }

  private final class Connection: @unchecked Sendable {
    let id: String
    let generation: Int
    let attempt: Int
    let origin: URL
    let isLoopback: Bool
    let answersQuickly: Bool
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
    var retryAttempt = 0
    var retryAfterLiveLoss = false
    var connectStartedAt: Date?
    var openedAt: Date?
    var retryWorkItem: DispatchWorkItem?
    var openTimeoutWorkItem: DispatchWorkItem?
    var stabilityWorkItem: DispatchWorkItem?
    var heartbeatWorkItem: DispatchWorkItem?
    var heartbeatTimeout: DispatchWorkItem?
    var inboundFrames: UInt64 = 0
    var probeId: UUID?
    var probeLongResume = false
    var probeStartedAt: Date?
    var probeDeadline: Date?
    var probeTimeoutWorkItem: DispatchWorkItem?
    var probeRecheckNeeded = false
    var probeUnanswered = false
    var silentCheckDelayWorkItem: DispatchWorkItem?
    var silentCheckRecheckWorkItem: DispatchWorkItem?
    var silentCheckRemoteWaitWorkItem: DispatchWorkItem?
    var silentCheckTask: URLSessionDataTask?
    var silentCheckFramesBefore: UInt64?
    var silentCheckStartedAt: Date?
    var pendingFrame = ""
    var outgoing: [String] = []
    var outgoingBytes = 0
    var previewRequestIds: Set<String> = []

    init(id: String, generation: Int, attempt: Int, origin: URL, token: String) {
      self.id = id
      self.generation = generation
      self.attempt = attempt
      self.origin = origin
      self.token = token
      let host = origin.host ?? ""
      self.isLoopback = WorkspaceConnections.isLoopbackHost(host)
      self.answersQuickly = self.isLoopback || WorkspaceConnections.isLocalLanHost(host)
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
      previewRequestIds.removeAll(keepingCapacity: false)
    }

    func cancelSilentCheck() {
      silentCheckDelayWorkItem?.cancel()
      silentCheckDelayWorkItem = nil
      silentCheckRecheckWorkItem?.cancel()
      silentCheckRecheckWorkItem = nil
      silentCheckRemoteWaitWorkItem?.cancel()
      silentCheckRemoteWaitWorkItem = nil
      silentCheckTask?.cancel()
      silentCheckTask = nil
      silentCheckFramesBefore = nil
      silentCheckStartedAt = nil
    }

    func cancelProbe() {
      probeId = nil
      probeLongResume = false
      probeStartedAt = nil
      probeDeadline = nil
      probeRecheckNeeded = false
      probeUnanswered = false
      probeTimeoutWorkItem?.cancel()
      probeTimeoutWorkItem = nil
      cancelSilentCheck()
    }

    func cancelHeartbeat() {
      heartbeatWorkItem?.cancel()
      heartbeatWorkItem = nil
      heartbeatTimeout?.cancel()
      heartbeatTimeout = nil
    }
  }

  private let changed: (String) -> Void
  private final class Receipt {
    var reply: ExactReply?
    var finished = false
    var wakesOnEvent = false
  }
  private var receipts: [String: Receipt] = [:]
  private var completedReceipts: [String] = []
  private var completedReceiptSet = Set<String>()
  private var connections: [String: Connection] = [:]
  private var events: [[String: Any]] = []
  private var bufferedBytes = 0
  private var eventVersion = 0
  private var previewEventsOnly = true
  private var previewNotifyScheduled = false
  private var nextAttempt = 0
  private var owner: String?
  private var session: URLSession?
  private var probeSession: URLSession?
  private var lifecycleObservers: [NSObjectProtocol] = []
  private var pathMonitor: NWPathMonitor?
  private let pathQueue = DispatchQueue(label: "com.exact.t3code.connections.network")
  private var networkOnline = true
  private var networkSignature: String?
  private var active = true
  private var backgroundedAt: Date?
  private var backgroundTaskId: UIBackgroundTaskIdentifier = .invalid
  private var backgroundGraceWorkItem: DispatchWorkItem?
  private var backgroundGraceGeneration: UInt64 = 0

  // Expo mobile parity constants (packages/client-runtime/src/connection/supervisor.ts & rpc/protocol.ts).
  private let pingInterval: TimeInterval = 5.0
  private let pingTimeout: TimeInterval = 15.0
  private let descriptorTimeout: TimeInterval = 10.0
  private let ticketTimeout: TimeInterval = 10.0
  private let socketOpenTimeout: TimeInterval = 15.0
  private let stabilityResetInterval: TimeInterval = 30.0
  private let longResumeThreshold: TimeInterval = 10.0
  private let longResumeProbeTimeout: TimeInterval = 1.5
  private let quickProbeTimeout: TimeInterval = 3.0
  private let remoteProbeTimeout: TimeInterval = 15.0
  private let silentSocketCheckDelay: TimeInterval = 0.5
  private let silentSocketRecheckDelay: TimeInterval = 1.0
  private let remoteSilentSocketAfter: TimeInterval = 2.5
  private let hostCheckTimeout: TimeInterval = 2.5
  private let backgroundGraceInterval: TimeInterval = 15.0

  private let maximumMessageBytes = 128 * 1024 * 1024
  private let backpressureBytes = 16 * 1024 * 1024
  private let maxEventsPerSync = 64
  private let maxBytesPerSync = 2 * 1024 * 1024
  private let maximumOutgoingBytes = 8 * 1024 * 1024
  private let maximumOutgoingFrames = 1024
  private let framePartPrefix: Character = "\u{001E}"

  init(changed: @escaping (String) -> Void) {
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

  private static func strippedHost(_ raw: String) -> String {
    let lower = raw.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
    if lower.hasPrefix("[") && lower.hasSuffix("]") {
      return String(lower.dropFirst().dropLast())
    }
    return lower
  }

  private static func isLoopbackHost(_ raw: String) -> Bool {
    let host = strippedHost(raw)
    if host.isEmpty { return false }
    if host == "localhost" || host == "::1" || host == "0:0:0:0:0:0:0:1" || host.hasSuffix(".localhost") {
      return true
    }
    return host.hasPrefix("127.")
  }

  private static func isLocalLanHost(_ raw: String) -> Bool {
    let host = strippedHost(raw)
    if host.isEmpty { return false }
    if host.hasSuffix(".local") { return true }
    if host.hasPrefix("10.") || host.hasPrefix("192.168.") || host.hasPrefix("169.254.") {
      return true
    }
    if host.hasPrefix("172.") {
      let parts = host.split(separator: ".")
      if parts.count == 4, let second = Int(parts[1]), (16...31).contains(second) {
        return true
      }
    }
    if host.hasPrefix("fe80:") || host.hasPrefix("fc") || host.hasPrefix("fd") {
      return host.contains(":")
    }
    return false
  }

  private func effectiveOnline(for connection: Connection) -> Bool {
    networkOnline || connection.isLoopback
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
      if !online { changed("connections") }
      return
    }
    let pathChanged = previousSignature != signature
    guard pathChanged || previousOnline != online else { return }

    if !online {
      // Match Expo: never instantly kill an already-connected socket on an OS offline report
      // (which can flash transiently on Wi-Fi/cellular handoff or loopback); probe live sockets instead.
      for connection in Array(connections.values) {
        if connection.isLoopback { continue }
        if connection.opened && !connection.ended {
          startProbe(connection, reason: .networkOffline)
        } else if !connection.ended {
          connection.retryWorkItem?.cancel()
          connection.retryWorkItem = nil
          finish(
            connection,
            reason: "You are offline",
            recoverable: true,
            failureKind: "offline",
            detail: "network path unsatisfied",
            scheduleRetry: false
          )
        }
      }
      changed("connections")
      return
    }

    if !previousOnline || pathChanged {
      for connection in Array(connections.values) {
        if connection.ended {
          if !connection.permanentFailure && active {
            connection.retryWorkItem?.cancel()
            connection.retryWorkItem = nil
            scheduleReplacement(after: connection, delay: 0, resetBackoff: true, ignoreOffline: false)
          }
        } else if !connection.opened {
          if !previousOnline {
            // Restart any stalled handshake immediately now that network is back.
            finish(
              connection,
              reason: "Reconnecting",
              recoverable: true,
              failureKind: "network",
              detail: "network restored during handshake",
              resetBackoff: true
            )
          }
        } else if connection.opened, pathChanged {
          startProbe(connection, reason: .networkChanged)
        }
      }
      if !previousOnline { changed("connections") }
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
              for receipt in receipts.values { receipt.reply?.fail("The connection session reset.") }
              receipts.removeAll()
              completedReceipts.removeAll(keepingCapacity: true)
              completedReceiptSet.removeAll(keepingCapacity: true)
              for connection in connections.values { connection.stop() }
              connections.removeAll()
              events.removeAll(keepingCapacity: true)
              bufferedBytes = 0
              previewEventsOnly = true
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
          if let existing = connections[id],
             existing.generation == generation,
             existing.origin == origin,
             existing.token == token {
            continue
          }
          connections[id]?.stop()
          nextAttempt += 1
          let connection = Connection(id: id, generation: generation, attempt: nextAttempt, origin: origin, token: token)
          connections[id] = connection
          if !effectiveOnline(for: connection) {
            finish(
              connection,
              reason: "You are offline",
              recoverable: true,
              failureKind: "offline",
              detail: "network path unsatisfied",
              scheduleRetry: false
            )
          } else {
            connect(connection)
          }
        }
      }

      // Drain a bounded batch per Exact JS turn so large bursts never overrun the turn budget.
      var drained: [[String: Any]] = []
      var drainedBytes = 0
      var consumed = 0
      for event in events {
        let dataBytes = (event["data"] as? String)?.utf8.count ?? 0
        if consumed > 0 && (consumed >= maxEventsPerSync || drainedBytes + dataBytes > maxBytesPerSync) {
          break
        }
        consumed += 1
        bufferedBytes = max(0, bufferedBytes - dataBytes)
        guard let id = event["id"] as? String, let generation = event["generation"] as? Int else {
          continue
        }
        if let activeConnection = connections[id] {
          if activeConnection.generation == generation {
            drained.append(event)
            drainedBytes += dataBytes
          }
        } else if event["attempt"] as? Int == 0 {
          drained.append(event)
          drainedBytes += dataBytes
        }
      }
      if consumed > 0 {
        events.removeFirst(consumed)
      }
      if events.isEmpty {
        previewEventsOnly = true
      } else {
        let topic = previewEventsOnly ? "connections.preview" : "connections"
        DispatchQueue.main.async { [weak self] in
          guard let self, !self.events.isEmpty else { return }
          self.changed(self.previewEventsOnly ? topic : "connections")
        }
      }
      if bufferedBytes < backpressureBytes {
        for connection in connections.values {
          let wasBackpressured = connection.backpressured
          connection.backpressured = false
          if wasBackpressured, active, connection.opened {
            scheduleHeartbeat(connection)
          }
          receive(connection)
        }
      }
      var reply: [String: Any] = ["events": drained, "networkOnline": networkOnline, "eventVersion": eventVersion]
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
      trackOutgoingPreviewRequest(connection, data: data)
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
      if request["cancel"] as? Bool == true {
        if let id = request["receipt"] as? String {
          receipts.removeValue(forKey: id)
          completedReceiptSet.remove(id)
        }
        return [:]
      }
      if let id = request["receipt"] as? String, completedReceiptSet.remove(id) != nil {
        return [:]
      }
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

  private func recordCompletedReceipt(_ id: String) {
    guard !id.isEmpty, completedReceiptSet.insert(id).inserted else { return }
    completedReceipts.append(id)
    if completedReceipts.count > 128 {
      let oldest = completedReceipts.removeFirst()
      completedReceiptSet.remove(oldest)
    }
  }

  func later(_ request: [String: Any], reply: ExactReply) {
    guard request["op"] as? String == "connections.wait" else {
      reply.fail("Unknown connection operation.")
      return
    }
    do {
      let wake = (request["wake"] as? Bool) ?? false
      let afterVersion = request["afterVersion"] as? Int
      if wake && (!events.isEmpty || (afterVersion != nil && eventVersion != afterVersion!)) {
        if let id = request["receipt"] as? String, UUID(uuidString: id) != nil {
          receipts.removeValue(forKey: id)
          recordCompletedReceipt(id)
        }
        reply.send(["woke": true, "eventVersion": eventVersion])
        return
      }
      let (id, receipt) = try receipt(request)
      receipt.wakesOnEvent = wake
      if receipt.finished {
        receipts.removeValue(forKey: id)
        reply.send([:])
      } else if receipt.reply == nil {
        receipt.reply = reply
      } else {
        reply.fail("This connection reply is already awaited.")
      }
    } catch let error as ExactNativeRefusal {
      reply.fail(error.description)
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
    completedReceipts.removeAll()
    completedReceiptSet.removeAll()
    for connection in connections.values { connection.stop() }
    connections.removeAll()
    events.removeAll()
    bufferedBytes = 0
    previewEventsOnly = true
    previewNotifyScheduled = false
    owner = nil
    session?.invalidateAndCancel()
    session = nil
    probeSession?.invalidateAndCancel()
    probeSession = nil
  }

  private func endBackgroundGrace() {
    backgroundGraceGeneration &+= 1
    backgroundGraceWorkItem?.cancel()
    backgroundGraceWorkItem = nil
    if backgroundTaskId != .invalid {
      let task = backgroundTaskId
      backgroundTaskId = .invalid
      UIApplication.shared.endBackgroundTask(task)
    }
  }

  private func enteredBackground() {
    if backgroundedAt == nil {
      backgroundedAt = Date()
    }
    endBackgroundGrace()
    let generation = backgroundGraceGeneration
    let suspend: () -> Void = { [weak self] in
      guard let self, self.backgroundGraceGeneration == generation, self.backgroundedAt != nil else { return }
      self.active = false
      for connection in self.connections.values {
        connection.retryWorkItem?.cancel()
        connection.retryWorkItem = nil
        connection.cancelProbe()
        connection.cancelHeartbeat()
      }
      self.endBackgroundGrace()
    }
    // Grant a 15s grace window in the background so brief app switches do not immediately suspend active turns.
    backgroundTaskId = UIApplication.shared.beginBackgroundTask(withName: "t3-connections-grace") {
      if Thread.isMainThread {
        suspend()
      } else {
        DispatchQueue.main.sync { suspend() }
      }
    }
    let work = DispatchWorkItem { suspend() }
    backgroundGraceWorkItem = work
    DispatchQueue.main.asyncAfter(deadline: .now() + backgroundGraceInterval, execute: work)
  }

  private func becameActive() {
    endBackgroundGrace()
    let wasInactive = !active
    let elapsed = backgroundedAt.map { Date().timeIntervalSince($0) }
    backgroundedAt = nil
    active = true
    // Deduplicate willEnterForeground + didBecomeActive in the same resume cycle.
    guard wasInactive || elapsed != nil else { return }
    let isLongResume = wasInactive || (elapsed ?? 0) >= longResumeThreshold
    let probeReason: ProbeReason = isLongResume ? .longResume : .shortResume
    let now = Date()

    for connection in Array(connections.values) {
      if connection.ended {
        if !connection.permanentFailure && (effectiveOnline(for: connection) || isLongResume) {
          connection.retryWorkItem?.cancel()
          connection.retryWorkItem = nil
          scheduleReplacement(after: connection, delay: 0, resetBackoff: true, ignoreOffline: isLongResume)
        }
      } else if !connection.opened {
        let inFlight = connection.descriptorTask != nil || connection.ticket != nil || connection.socket != nil
        let stalledHandshake = inFlight && (isLongResume || (connection.connectStartedAt.map { now.timeIntervalSince($0) > 5 } == true))
        if stalledHandshake {
          finish(
            connection,
            reason: "Reconnecting",
            recoverable: true,
            failureKind: "timeout",
            detail: isLongResume ? "long resume interrupted in-flight connect" : "stalled handshake on foreground",
            resetBackoff: true,
            ignoreOffline: isLongResume
          )
        } else if !inFlight {
          connection.retryWorkItem?.cancel()
          connection.retryWorkItem = nil
          connect(connection, ignoreOffline: isLongResume)
        }
      } else if connection.opened, connection.socket != nil {
        if !connection.backpressured {
          receive(connection)
          scheduleHeartbeat(connection)
          startProbe(connection, reason: probeReason)
        }
      }
    }
  }

  private func probeTimeout(for reason: ProbeReason, connection: Connection) -> TimeInterval {
    switch reason {
    case .longResume:
      return longResumeProbeTimeout
    case .networkOffline, .manualRetry:
      return quickProbeTimeout
    case .shortResume, .networkChanged:
      return connection.answersQuickly ? quickProbeTimeout : remoteProbeTimeout
    }
  }

  private func startProbe(_ connection: Connection, reason: ProbeReason) {
    guard current(connection), connection.opened, connection.socket != nil else { return }
    let now = Date()
    let timeout = probeTimeout(for: reason, connection: connection)
    let targetDeadline = now.addingTimeInterval(timeout)

    if let existingProbeId = connection.probeId {
      if reason == .longResume && !connection.probeLongResume {
        connection.probeLongResume = true
        connection.probeStartedAt = now
      }
      if let currentDeadline = connection.probeDeadline, targetDeadline < currentDeadline {
        connection.probeDeadline = targetDeadline
        rescheduleProbeTimeout(connection, probeId: existingProbeId, deadline: targetDeadline)
      }
      if connection.silentCheckDelayWorkItem != nil || connection.silentCheckTask != nil || connection.silentCheckRecheckWorkItem != nil || connection.silentCheckRemoteWaitWorkItem != nil {
        connection.probeRecheckNeeded = true
      } else {
        startSilentSocketCheck(connection, probeId: existingProbeId)
      }
      return
    }

    let probeId = UUID()
    connection.probeId = probeId
    connection.probeLongResume = (reason == .longResume)
    connection.probeStartedAt = now
    connection.probeDeadline = targetDeadline
    connection.probeUnanswered = true
    connection.probeRecheckNeeded = false
    rescheduleProbeTimeout(connection, probeId: probeId, deadline: targetDeadline)
    // Application-level protocol Ping verifies end-to-end reachability (unlike WS control pings answered by edge proxies).
    enqueueOutgoing(connection, frame: "{\"_tag\":\"Ping\"}")
    startSilentSocketCheck(connection, probeId: probeId)
  }

  private func rescheduleProbeTimeout(_ connection: Connection, probeId: UUID, deadline: Date) {
    connection.probeTimeoutWorkItem?.cancel()
    let remaining = max(0, deadline.timeIntervalSinceNow)
    let work = DispatchWorkItem { [weak self, weak connection] in
      guard let self, let connection, self.current(connection), connection.probeId == probeId else { return }
      let isLong = connection.probeLongResume
      connection.cancelProbe()
      self.finish(
        connection,
        reason: "Reconnecting",
        recoverable: true,
        failureKind: "timeout",
        detail: isLong ? "long resume probe timeout (\(self.longResumeProbeTimeout)s)" : "connection health probe timeout",
        resetBackoff: true,
        ignoreOffline: isLong,
        liveLoss: true
      )
    }
    connection.probeTimeoutWorkItem = work
    DispatchQueue.main.asyncAfter(deadline: .now() + remaining, execute: work)
  }

  private func startSilentSocketCheck(_ connection: Connection, probeId: UUID) {
    guard current(connection), connection.probeId == probeId else { return }
    connection.cancelSilentCheck()
    connection.probeRecheckNeeded = false
    let delay = DispatchWorkItem { [weak self, weak connection] in
      guard let self, let connection, self.current(connection), connection.probeId == probeId else { return }
      connection.silentCheckDelayWorkItem = nil
      connection.silentCheckFramesBefore = connection.inboundFrames
      connection.silentCheckStartedAt = Date()
      self.runSilentSocketHostCheck(connection, probeId: probeId)
    }
    connection.silentCheckDelayWorkItem = delay
    DispatchQueue.main.asyncAfter(deadline: .now() + silentSocketCheckDelay, execute: delay)
  }

  private func runSilentSocketHostCheck(_ connection: Connection, probeId: UUID) {
    guard current(connection), connection.probeId == probeId else { return }
    guard let framesBefore = connection.silentCheckFramesBefore else { return }
    if connection.inboundFrames != framesBefore {
      handleSilentSocketAlive(connection, probeId: probeId)
      return
    }
    let urlSession = ensureProbeSession()
    var request = URLRequest(url: connection.origin.appendingPathComponent(".well-known/t3/environment"))
    request.httpMethod = "GET"
    request.cachePolicy = .reloadIgnoringLocalCacheData
    request.timeoutInterval = hostCheckTimeout
    let task = urlSession.dataTask(with: request) { [weak self, weak connection] data, response, error in
      DispatchQueue.main.async {
        guard let self, let connection, self.current(connection), connection.probeId == probeId else { return }
        connection.silentCheckTask = nil
        guard let framesBefore = connection.silentCheckFramesBefore else { return }
        if connection.inboundFrames != framesBefore {
          self.handleSilentSocketAlive(connection, probeId: probeId)
          return
        }
        var hostAnswered = false
        if error == nil, let http = response as? HTTPURLResponse {
          if http.statusCode == 200, let data, data.count <= 64 * 1024,
             let json = try? JSONSerialization.jsonObject(with: data) as? [String: Any] {
            let reportedId = json["environmentId"] as? String
            hostAnswered = reportedId == nil || reportedId?.isEmpty == true || reportedId == connection.id
          } else if http.statusCode == 404 {
            // Older servers without /.well-known/t3/environment still prove host reachability on 404.
            hostAnswered = true
          }
        }
        if !hostAnswered {
          let recheck = DispatchWorkItem { [weak self, weak connection] in
            guard let self, let connection, self.current(connection), connection.probeId == probeId else { return }
            connection.silentCheckRecheckWorkItem = nil
            self.runSilentSocketHostCheck(connection, probeId: probeId)
          }
          connection.silentCheckRecheckWorkItem = recheck
          DispatchQueue.main.asyncAfter(deadline: .now() + self.silentSocketRecheckDelay, execute: recheck)
          return
        }
        let finalizeSilent = { [weak self, weak connection] in
          guard let self, let connection, self.current(connection), connection.probeId == probeId else { return }
          guard let latestFramesBefore = connection.silentCheckFramesBefore else { return }
          if connection.inboundFrames != latestFramesBefore {
            self.handleSilentSocketAlive(connection, probeId: probeId)
            return
          }
          connection.cancelProbe()
          self.finish(
            connection,
            reason: "Reconnecting",
            recoverable: true,
            failureKind: "timeout",
            detail: "silent socket: host answered HTTP check while socket delivered no frames",
            resetBackoff: true,
            ignoreOffline: true,
            liveLoss: true
          )
        }
        if !connection.answersQuickly && !connection.probeLongResume,
           let startedAt = connection.silentCheckStartedAt {
          let elapsed = Date().timeIntervalSince(startedAt)
          let remaining = self.remoteSilentSocketAfter - elapsed
          if remaining > 0 {
            let waitItem = DispatchWorkItem { finalizeSilent() }
            connection.silentCheckRemoteWaitWorkItem = waitItem
            DispatchQueue.main.asyncAfter(deadline: .now() + remaining, execute: waitItem)
            return
          }
        }
        finalizeSilent()
      }
    }
    connection.silentCheckTask = task
    task.resume()
  }

  private func handleSilentSocketAlive(_ connection: Connection, probeId: UUID) {
    guard current(connection), connection.probeId == probeId else { return }
    connection.cancelSilentCheck()
    // Match Expo: a live frame during a long resume extends the 1.5s deadline to 3s.
    if connection.probeLongResume, let startedAt = connection.probeStartedAt {
      let extended = startedAt.addingTimeInterval(quickProbeTimeout)
      if let currentDeadline = connection.probeDeadline, extended > currentDeadline {
        connection.probeDeadline = extended
        rescheduleProbeTimeout(connection, probeId: probeId, deadline: extended)
      }
    }
    if connection.probeRecheckNeeded {
      startSilentSocketCheck(connection, probeId: probeId)
    }
  }

  private func probeFrameReceived(_ connection: Connection, isPong: Bool) {
    guard let probeId = connection.probeId else { return }
    if isPong {
      connection.cancelProbe()
      if !connection.backpressured {
        scheduleHeartbeat(connection)
      }
      return
    }
    if let framesBefore = connection.silentCheckFramesBefore, connection.inboundFrames > framesBefore {
      handleSilentSocketAlive(connection, probeId: probeId)
    }
  }

  private func connection(_ request: [String: Any]) throws -> Connection {
    guard let id = request["id"] as? String, let generation = request["generation"] as? Int,
          let connection = connections[id], connection.generation == generation else {
      throw ExactNativeRefusal("This environment is disconnected.")
    }
    return connection
  }

  // Expo supervisor backoff: 250ms jittered on first live-session loss, else min(300s, 1s * 2^(n+1)) jittered 0.5..1.0.
  private func retryDelay(failureCountBefore: Int, firstLiveLoss: Bool) -> TimeInterval {
    if firstLiveLoss {
      return 0.25 * Double.random(in: 0.5...1.0)
    }
    let exponent = Double(min(max(0, failureCountBefore) + 1, 18))
    let ceiling = min(300.0, 1.0 * pow(2.0, exponent))
    return (ceiling / 2.0) + (ceiling / 2.0) * Double.random(in: 0.0...1.0)
  }

  private func scheduleReplacement(
    after previous: Connection,
    delay: TimeInterval,
    resetBackoff: Bool,
    ignoreOffline: Bool
  ) {
    guard connections[previous.id] === previous, !previous.permanentFailure, active else { return }
    guard effectiveOnline(for: previous) || ignoreOffline else { return }
    previous.retryWorkItem?.cancel()
    let start = DispatchWorkItem { [weak self, weak previous] in
      guard let self, let previous, self.connections[previous.id] === previous, self.active else { return }
      guard self.effectiveOnline(for: previous) || ignoreOffline else { return }
      previous.retryWorkItem = nil
      self.nextAttempt += 1
      let replacement = Connection(
        id: previous.id,
        generation: previous.generation,
        attempt: self.nextAttempt,
        origin: previous.origin,
        token: previous.token
      )
      replacement.retryAttempt = resetBackoff ? 0 : previous.retryAttempt
      replacement.retryAfterLiveLoss = resetBackoff ? false : previous.retryAfterLiveLoss
      self.connections[previous.id] = replacement
      self.enqueue(
        replacement,
        type: "connecting",
        clearError: resetBackoff || previous.retryAfterLiveLoss
      )
      self.connect(replacement, ignoreOffline: ignoreOffline)
    }
    previous.retryWorkItem = start
    if delay > 0 {
      DispatchQueue.main.asyncAfter(deadline: .now() + delay, execute: start)
    } else {
      start.perform()
    }
  }

  private func connect(_ connection: Connection, ignoreOffline: Bool = false) {
    guard current(connection) else { return }
    if !effectiveOnline(for: connection) && !ignoreOffline {
      finish(
        connection,
        reason: "You are offline",
        recoverable: true,
        failureKind: "offline",
        detail: "network path unsatisfied",
        scheduleRetry: false
      )
      return
    }
    connection.connectStartedAt = Date()
    verifyEnvironmentDescriptor(connection)
  }

  private func ensureSession() -> URLSession {
    if let existing = session { return existing }
    let configuration = URLSessionConfiguration.default
    configuration.protocolClasses = []
    configuration.requestCachePolicy = .reloadIgnoringLocalCacheData
    let created = URLSession(configuration: configuration, delegate: self, delegateQueue: .main)
    session = created
    return created
  }

  private func ensureProbeSession() -> URLSession {
    if let existing = probeSession { return existing }
    let configuration = URLSessionConfiguration.ephemeral
    configuration.protocolClasses = []
    configuration.requestCachePolicy = .reloadIgnoringLocalCacheData
    configuration.urlCache = nil
    let created = URLSession(configuration: configuration, delegate: self, delegateQueue: .main)
    probeSession = created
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
    request.cachePolicy = .reloadIgnoringLocalCacheData
    request.timeoutInterval = descriptorTimeout
    let task = urlSession.dataTask(with: request) { [weak self, weak connection] data, response, error in
      DispatchQueue.main.async {
        guard let self, let connection, self.current(connection) else { return }
        connection.descriptorTask = nil
        if let error {
          self.finish(
            connection,
            reason: "Could not reach the environment.",
            recoverable: self.transient(error),
            failureKind: self.effectiveOnline(for: connection) ? "network" : "offline",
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
        if http.statusCode == 426 {
          self.finish(
            connection,
            reason: "This server uses an unsupported T3 Code protocol. Update the client and server before connecting.",
            recoverable: false,
            permanent: true,
            failureKind: "unsupported",
            detail: "descriptor HTTP 426",
            httpStatus: 426
          )
          return
        }
        let authFailure = http.statusCode == 401 || http.statusCode == 403
        let message = self.serverErrorMessage(from: data) ?? (authFailure ? "Pairing required" : "Could not connect to the environment.")
        let retryable = !authFailure && (http.statusCode == 408 || http.statusCode == 429 || (500...599).contains(http.statusCode))
        self.finish(
          connection,
          reason: message,
          recoverable: retryable,
          permanent: !retryable,
          failureKind: authFailure ? "auth" : retryable ? "server" : "unsupported",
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
    request.cachePolicy = .reloadIgnoringLocalCacheData
    request.setValue("Bearer \(connection.token)", forHTTPHeaderField: "Authorization")
    request.timeoutInterval = ticketTimeout
    let task = urlSession.dataTask(with: request) { [weak self, weak connection] data, response, error in
      DispatchQueue.main.async {
        guard let self, let connection, self.current(connection) else { return }
        connection.ticket = nil
        if let error {
          self.finish(
            connection,
            reason: "Could not connect to the environment.",
            recoverable: self.transient(error),
            failureKind: self.effectiveOnline(for: connection) ? "network" : "offline",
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
          let unsupported = http.statusCode == 426
          let reason = authFailure
            ? (serverMessage ?? "Pairing required")
            : unsupported
              ? "This server uses an unsupported T3 Code protocol. Update the client and server before connecting."
              : (serverMessage ?? "Could not connect to the environment.")
          let retryable = !authFailure && !unsupported && (http.statusCode == 408 || http.statusCode == 429 || (500...599).contains(http.statusCode))
          self.finish(
            connection,
            reason: reason,
            recoverable: retryable,
            permanent: authFailure || unsupported,
            failureKind: authFailure ? "auth" : unsupported ? "unsupported" : "server",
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
        let deviceType = UIDevice.current.userInterfaceIdiom == .pad ? "tablet" : "phone"
        url.scheme = url.scheme == "https" ? "wss" : "ws"
        url.path = "/ws"
        url.queryItems = [
          URLQueryItem(name: "wsTicket", value: ticket),
          URLQueryItem(name: "orchestrationProtocol", value: "2"),
          URLQueryItem(name: "frameParts", value: "1"),
          URLQueryItem(name: "clientCapabilities", value: "settings-secret-references"),
          URLQueryItem(name: "clientSurface", value: "mobile"),
          URLQueryItem(name: "clientDeviceType", value: deviceType),
          URLQueryItem(name: "clientOs", value: "ios"),
          URLQueryItem(name: "connectionMethod", value: "direct"),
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
        wsRequest.cachePolicy = .reloadIgnoringLocalCacheData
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
            detail: "websocket open timeout after \(Int(self.socketOpenTimeout))s"
          )
        }
        connection.openTimeoutWorkItem?.cancel()
        connection.openTimeoutWorkItem = openTimeout
        DispatchQueue.main.asyncAfter(deadline: .now() + self.socketOpenTimeout, execute: openTimeout)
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
      if connection.heartbeatTimeout == nil {
        let timeout = DispatchWorkItem { [weak self, weak connection] in
          guard let self, let connection, self.current(connection), connection.opened else { return }
          connection.heartbeatTimeout = nil
          self.finish(
            connection,
            reason: "Reconnecting",
            recoverable: true,
            failureKind: "timeout",
            detail: "protocol ping timeout after \(Int(self.pingTimeout))s",
            liveLoss: true
          )
        }
        connection.heartbeatTimeout = timeout
        DispatchQueue.main.asyncAfter(deadline: .now() + self.pingTimeout, execute: timeout)
      }
      // Serialize protocol Ping through the outgoing queue so it never races with regular RPC frames.
      self.enqueueOutgoing(connection, frame: "{\"_tag\":\"Ping\"}")
    }
    connection.heartbeatWorkItem = heartbeat
    DispatchQueue.main.asyncAfter(deadline: .now() + pingInterval, execute: heartbeat)
  }

  private func heartbeatFrameReceived(_ connection: Connection) {
    connection.heartbeatTimeout?.cancel()
    connection.heartbeatTimeout = nil
    scheduleHeartbeat(connection)
  }

  private func current(_ connection: Connection) -> Bool {
    connections[connection.id] === connection && !connection.ended
  }

  private func requestIdentifier(_ raw: Any?) -> String? {
    if let text = raw as? String, !text.isEmpty { return text }
    if let number = raw as? NSNumber { return number.stringValue }
    return nil
  }

  private func trackOutgoingPreviewRequest(_ connection: Connection, data: String) {
    guard data.contains("\"assets.createUrl\"") || data.contains("\"Interrupt\""),
          let raw = data.data(using: .utf8),
          let json = try? JSONSerialization.jsonObject(with: raw) as? [String: Any],
          let frameTag = json["_tag"] as? String else {
      return
    }
    if frameTag == "Interrupt" {
      if let id = requestIdentifier(json["requestId"]) {
        connection.previewRequestIds.remove(id)
      }
      return
    }
    guard frameTag == "Request",
          json["tag"] as? String == "assets.createUrl",
          let id = requestIdentifier(json["id"]),
          let payload = json["payload"] as? [String: Any],
          let resource = payload["resource"] as? [String: Any],
          let resourceTag = resource["_tag"] as? String,
          resourceTag == "attachment" || resourceTag == "media-file" || resourceTag == "tool-output-image" else {
      return
    }
    if connection.previewRequestIds.count >= 512 {
      connection.previewRequestIds.removeAll(keepingCapacity: true)
    }
    connection.previewRequestIds.insert(id)
  }

  private func isPreviewOnlyMessage(_ whole: String, connection: Connection) -> Bool {
    guard !connection.previewRequestIds.isEmpty,
          whole.utf8.count <= 65_536,
          whole.contains("\"Exit\""),
          let raw = whole.data(using: .utf8),
          let json = try? JSONSerialization.jsonObject(with: raw) else {
      return false
    }
    let frames: [[String: Any]]
    if let single = json as? [String: Any] {
      frames = [single]
    } else if let array = json as? [[String: Any]], !array.isEmpty {
      frames = array
    } else {
      return false
    }
    var matched: [String] = []
    matched.reserveCapacity(frames.count)
    for frame in frames {
      guard frame["_tag"] as? String == "Exit",
            let id = requestIdentifier(frame["requestId"]),
            connection.previewRequestIds.contains(id) else {
        return false
      }
      matched.append(id)
    }
    for id in matched {
      connection.previewRequestIds.remove(id)
    }
    return true
  }

  private func wakeWaiters() -> Int {
    let keys = receipts.compactMap { key, receipt in
      receipt.wakesOnEvent && receipt.reply != nil ? key : nil
    }
    var woken = 0
    for key in keys {
      guard let receipt = receipts.removeValue(forKey: key), let reply = receipt.reply else { continue }
      recordCompletedReceipt(key)
      reply.send(["woke": true, "eventVersion": eventVersion])
      woken += 1
    }
    return woken
  }

  private func schedulePreviewChanged() {
    guard !previewNotifyScheduled else { return }
    previewNotifyScheduled = true
    DispatchQueue.main.async { [weak self] in
      guard let self else { return }
      self.previewNotifyScheduled = false
      guard !self.events.isEmpty else { return }
      self.changed("connections.preview")
    }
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
    closeCode: Int = 0,
    liveLoss: Bool = false,
    clearError: Bool = false,
    previewOnly: Bool = false
  ) {
    let wasEmpty = events.isEmpty
    let hadCatalogEvent = !wasEmpty && !previewEventsOnly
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
      if liveLoss { event["liveLoss"] = true }
      if httpStatus > 0 { event["httpStatus"] = httpStatus }
      if closeCode > 0 { event["closeCode"] = closeCode }
    } else if type == "connecting" {
      event["retryAttempt"] = connection.retryAttempt
      if clearError { event["clearError"] = true }
    }
    events.append(event)
    bufferedBytes += data.utf8.count
    eventVersion &+= 1
    previewEventsOnly = wasEmpty ? previewOnly : (previewEventsOnly && previewOnly)
    let woken = wakeWaiters()
    if !previewOnly {
      if !hadCatalogEvent { changed("connections") }
    } else if woken == 0 {
      schedulePreviewChanged()
    } else {
      let version = eventVersion
      DispatchQueue.main.asyncAfter(deadline: .now() + 0.05) { [weak self] in
        guard let self, !self.events.isEmpty, self.eventVersion == version, self.previewEventsOnly else { return }
        self.changed("connections.preview")
      }
    }
  }

  private func blockedCloseCode(_ code: URLSessionWebSocketTask.CloseCode) -> String? {
    switch code.rawValue {
    case 4001, 4003:
      return "auth"
    case 4026:
      return "unsupported"
    default:
      return nil
    }
  }

  // Match Expo: every transport/socket error is transient except explicit auth, mismatch, or unsupported protocol.
  private func transient(_ error: Error, socket: URLSessionWebSocketTask? = nil) -> Bool {
    if let socket {
      if let response = socket.response as? HTTPURLResponse {
        if response.statusCode == 401 || response.statusCode == 403 || response.statusCode == 426 {
          return false
        }
        if response.statusCode == 408 || response.statusCode == 429 || (500...599).contains(response.statusCode) {
          return true
        }
        if (400...499).contains(response.statusCode) { return false }
      }
      if blockedCloseCode(socket.closeCode) != nil { return false }
    }
    if let urlError = error as? URLError, urlError.code == .unsupportedURL || urlError.code == .badURL {
      return false
    }
    return true
  }

  private func classifyFailure(_ error: Error, socket: URLSessionWebSocketTask? = nil, isLoopback: Bool = false) -> String {
    if !networkOnline && !isLoopback { return "offline" }
    if let response = socket?.response as? HTTPURLResponse {
      if response.statusCode == 401 || response.statusCode == 403 { return "auth" }
      if response.statusCode == 426 { return "unsupported" }
      if (500...599).contains(response.statusCode) { return "server" }
    }
    if let closeCode = socket?.closeCode, let blocked = blockedCloseCode(closeCode) {
      return blocked
    }
    if let urlError = error as? URLError {
      if !isLoopback && (urlError.code == .notConnectedToInternet || urlError.code == .dataNotAllowed || urlError.code == .internationalRoamingOff) {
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
    closeCode: Int = 0,
    resetBackoff: Bool = false,
    ignoreOffline: Bool = false,
    scheduleRetry: Bool = true,
    liveLoss liveLossOverride: Bool? = nil
  ) {
    guard current(connection) else { return }
    let wasOpened = connection.opened
    let probeFailed = connection.probeUnanswered
    let effectiveLiveLoss = liveLossOverride ?? wasOpened
    let failureCountBefore = connection.retryAttempt
    let immediateProbeRetry = recoverable && (resetBackoff || probeFailed)
    let firstLiveLoss = recoverable && !immediateProbeRetry && effectiveLiveLoss && failureCountBefore == 0
    NSLog(
      "WorkspaceConnections: close id=%@ gen=%d attempt=%d opened=%@ recoverable=%@ retry=%d detail=%@",
      connection.id,
      connection.generation,
      connection.attempt,
      wasOpened ? "true" : "false",
      recoverable ? "true" : "false",
      failureCountBefore,
      detail.isEmpty ? reason : detail
    )
    connection.stop()
    connection.recoverable = recoverable
    connection.permanentFailure = permanent
    connection.retryAfterLiveLoss = recoverable && effectiveLiveLoss

    let canRetryNow = scheduleRetry && active && recoverable && (effectiveOnline(for: connection) || ignoreOffline)
    var retryDelaySeconds: TimeInterval = 0
    if immediateProbeRetry {
      connection.retryAttempt = 0
      retryDelaySeconds = 0
    } else if recoverable {
      connection.retryAttempt = failureCountBefore + 1
      retryDelaySeconds = retryDelay(failureCountBefore: failureCountBefore, firstLiveLoss: firstLiveLoss)
    }

    let reportedReason = (effectiveLiveLoss && recoverable) ? "Reconnecting" : reason
    enqueue(
      connection,
      type: "close",
      reason: reportedReason,
      recoverable: recoverable && (effectiveOnline(for: connection) || ignoreOffline),
      failureKind: failureKind,
      detail: detail,
      httpStatus: httpStatus,
      closeCode: closeCode,
      liveLoss: effectiveLiveLoss
    )

    if canRetryNow {
      scheduleReplacement(
        after: connection,
        delay: retryDelaySeconds,
        resetBackoff: immediateProbeRetry,
        ignoreOffline: ignoreOffline
      )
    }
  }

  private func controlTag(_ frame: String) -> String? {
    guard frame.count <= 160, frame.contains("\"_tag\""),
          let data = frame.data(using: .utf8),
          let json = try? JSONSerialization.jsonObject(with: data) else {
      return nil
    }
    if let object = json as? [String: Any], let tag = object["_tag"] as? String {
      return tag
    }
    if let array = json as? [[String: Any]], array.count == 1, let tag = array[0]["_tag"] as? String {
      return tag
    }
    return nil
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
          let kind = self.classifyFailure(error, socket: socket, isLoopback: connection.isLoopback)
          let blocked = kind == "auth" || kind == "unsupported"
          self.finish(
            connection,
            reason: kind == "offline"
              ? "You are offline"
              : kind == "auth"
                ? "Pairing required"
                : kind == "unsupported"
                  ? "This server uses an unsupported T3 Code protocol. Update the client and server before connecting."
                  : "Disconnected. Reconnect to continue.",
            recoverable: !blocked && self.transient(error, socket: socket),
            permanent: blocked,
            failureKind: kind,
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
          self.finish(connection, reason: "The environment sent an unreadable message.", recoverable: true, failureKind: "server", detail: "non-utf8 frame")
          return
        }
        connection.inboundFrames &+= 1
        self.heartbeatFrameReceived(connection)
        if text.first == self.framePartPrefix {
          self.probeFrameReceived(connection, isPong: false)
          let part = text.dropFirst()
          guard connection.pendingFrame.utf8.count + part.utf8.count <= self.maximumMessageBytes else {
            self.finish(connection, reason: "The environment response exceeded this client's buffer.", recoverable: true, failureKind: "server", detail: "split frame exceeded \(self.maximumMessageBytes) bytes")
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
            self.finish(connection, reason: "The environment response exceeded this client's buffer.", recoverable: true, failureKind: "server", detail: "reassembled frame exceeded \(self.maximumMessageBytes) bytes")
            return
          }
          whole = connection.pendingFrame + text
          connection.pendingFrame.removeAll(keepingCapacity: false)
        }
        guard whole.utf8.count <= self.maximumMessageBytes else {
          self.finish(connection, reason: "The environment response exceeded this client's buffer.", recoverable: true, failureKind: "server", detail: "frame exceeded \(self.maximumMessageBytes) bytes")
          return
        }
        if let tag = self.controlTag(whole) {
          if tag == "Pong" {
            self.probeFrameReceived(connection, isPong: true)
            self.receive(connection)
            return
          }
          if tag == "Ping" {
            self.probeFrameReceived(connection, isPong: false)
            self.enqueueOutgoing(connection, frame: "{\"_tag\":\"Pong\"}")
            self.receive(connection)
            return
          }
        }
        self.probeFrameReceived(connection, isPong: false)
        let previewOnly = self.isPreviewOnlyMessage(whole, connection: connection)
        self.enqueue(connection, type: "message", data: whole, previewOnly: previewOnly)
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
          let kind = self.classifyFailure(error, socket: socket, isLoopback: connection.isLoopback)
          let blocked = kind == "auth" || kind == "unsupported"
          self.finish(
            connection,
            reason: "The connection closed before the message could be sent.",
            recoverable: !blocked && self.transient(error, socket: socket),
            permanent: blocked,
            failureKind: kind,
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
    DispatchQueue.main.asyncAfter(deadline: .now() + stabilityResetInterval, execute: stable)
    if active { scheduleHeartbeat(connection) }
    receive(connection)
    enqueue(connection, type: "open")
  }

  func urlSession(_ session: URLSession, webSocketTask: URLSessionWebSocketTask, didCloseWith closeCode: URLSessionWebSocketTask.CloseCode, reason: Data?) {
    guard let connection = connections.values.first(where: { $0.socket === webSocketTask }) else { return }
    let closeText = reason.flatMap { String(data: $0, encoding: .utf8) } ?? ""
    let blockedKind = blockedCloseCode(closeCode)
    let isBlocked = blockedKind != nil
    let reasonText: String
    if !closeText.isEmpty {
      reasonText = closeText
    } else if blockedKind == "auth" {
      reasonText = "Pairing required"
    } else if blockedKind == "unsupported" {
      reasonText = "This server uses an unsupported T3 Code protocol. Update the client and server before connecting."
    } else {
      reasonText = "Disconnected. Reconnect to continue."
    }
    finish(
      connection,
      reason: reasonText,
      recoverable: !isBlocked,
      permanent: isBlocked,
      failureKind: blockedKind ?? "server",
      detail: "didClose code=\(closeCode.rawValue) reason=\(closeText)",
      closeCode: closeCode.rawValue
    )
  }

  func urlSession(_ session: URLSession, task: URLSessionTask, didCompleteWithError error: Error?) {
    guard let error, let connection = connections.values.first(where: { $0.socket === task }) else { return }
    let httpStatus = (connection.socket?.response as? HTTPURLResponse)?.statusCode ?? 0
    let kind = classifyFailure(error, socket: connection.socket, isLoopback: connection.isLoopback)
    let authError = httpStatus == 401 || httpStatus == 403 || kind == "auth"
    let unsupported = httpStatus == 426 || kind == "unsupported"
    let permanent = authError || unsupported
    let reason = authError
      ? "Pairing required"
      : unsupported
        ? "This server uses an unsupported T3 Code protocol. Update the client and server before connecting."
        : kind == "offline"
          ? "You are offline"
          : "Could not connect to the environment."
    finish(
      connection,
      reason: reason,
      recoverable: !permanent && transient(error, socket: connection.socket),
      permanent: permanent,
      failureKind: kind,
      detail: "didComplete error: \(describe(error, socket: connection.socket))",
      httpStatus: httpStatus
    )
  }

  func urlSession(_ session: URLSession, task: URLSessionTask, willPerformHTTPRedirection response: HTTPURLResponse, newRequest request: URLRequest, completionHandler: @escaping (URLRequest?) -> Void) {
    completionHandler(nil)
  }
}
