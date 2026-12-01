import UIKit

private final class WorkspaceTabBar: UITabBar {
  var onContentLayout: ((CGRect) -> Void)?

  override func layoutSubviews() {
    super.layoutSubviews()
    // iOS 26.6 doesn't copy item identifiers onto its tab buttons; the bar holds no other controls.
    let identified = tabButtons(in: self) { $0.accessibilityIdentifier?.hasPrefix("workspace-tab-") == true }
    let candidates = identified.isEmpty ? tabButtons(in: self) { _ in true } : identified
    // Pressing a tab adds a magnified copy of the row for the glass lens, without identifiers.
    // Sizing compose from it leaves compose enlarged until the bar lays out again.
    let buttons = candidates.filter {
      let converted = convert($0.bounds, from: $0).size
      return abs(converted.width - $0.bounds.width) < 1 && abs(converted.height - $0.bounds.height) < 1
    }
    let row = buttons.reduce(CGRect.null) { $0.union(convert($1.bounds, from: $1)) }
    if !row.isNull { onContentLayout?(row) }
  }

  override func safeAreaInsetsDidChange() {
    super.safeAreaInsetsDidChange()
    invalidateIntrinsicContentSize()
  }

  private func tabButtons(in view: UIView, matching match: (UIView) -> Bool) -> [UIView] {
    view.subviews.filter { !$0.isHidden }.flatMap { subview in
      if subview is UIControl, match(subview) { return [subview] }
      return tabButtons(in: subview, matching: match)
    }
  }
}

final class T3SidebarTabBarView: UIView, UITabBarDelegate {
  var onSelectionChange: ((String) -> Void)?
  var onCompose: (() -> Void)?
  private let tabBar = WorkspaceTabBar()
  private let composeButton = UIButton(type: .system)
  private lazy var tabBarTrailing = tabBar.trailingAnchor.constraint(equalTo: trailingAnchor)
  private var itemsByTab: [String: UITabBarItem] = [:]
  var tracksTransitions = false
  var rootVisible = true {
    didSet {
      guard !tracksTransitions || window == nil else { return }
      applyVisibility(rootVisible)
    }
  }
  var tabs = ["threads", "pullRequests", "usage", "settings"] {
    didSet { if tabs != oldValue { updateItems() } }
  }
  var selectedTab = "threads" { didSet { updateSelection() } }
  var selectedColor: UIColor = .systemBlue { didSet { tabBar.tintColor = selectedColor } }
  var compact = false {
    didSet {
      tabBarTrailing.constant = showsCompose ? (compact ? -64 : -76) : 0
      tabBar.setNeedsLayout()
    }
  }
  var showsCompose = false {
    didSet {
      composeButton.isHidden = !showsCompose
      tabBarTrailing.constant = showsCompose ? (compact ? -64 : -76) : 0
      tabBar.setNeedsLayout()
      setNeedsLayout()
    }
  }
  var appearance = "system" {
    didSet {
      switch appearance {
      case "dark": overrideUserInterfaceStyle = .dark
      case "light": overrideUserInterfaceStyle = .light
      default: overrideUserInterfaceStyle = .unspecified
      }
    }
  }

  override init(frame: CGRect) {
    super.init(frame: frame)
    tabBar.itemPositioning = .fill
    if #available(iOS 17.0, *) {
      tabBar.traitOverrides.horizontalSizeClass = .compact
    }
    tabBar.delegate = self
    tabBar.translatesAutoresizingMaskIntoConstraints = false
    addSubview(tabBar)
    NSLayoutConstraint.activate([
      tabBar.leadingAnchor.constraint(equalTo: leadingAnchor),
      tabBarTrailing,
      tabBar.bottomAnchor.constraint(equalTo: bottomAnchor),
    ])
    tabBar.onContentLayout = { [weak self] frame in self?.layoutCompose(alongside: frame) }
    composeButton.accessibilityLabel = "New chat"
    composeButton.addAction(UIAction { [weak self] _ in self?.onCompose?() }, for: .touchUpInside)
    composeButton.isHidden = true
    addSubview(composeButton)
    configureCompose()
    prepareItems()
    updateItems()
  }

  required init?(coder: NSCoder) { fatalError("init(coder:) is unavailable") }

  func applyVisibility(_ visible: Bool) {
    alpha = visible ? 1 : 0
    transform = visible ? .identity : CGAffineTransform(translationX: 0, y: 24)
    isUserInteractionEnabled = visible
  }

  func followTransition(toRoot: Bool, coordinator: UIViewControllerTransitionCoordinator?) {
    guard tracksTransitions else { return }
    guard let coordinator else {
      applyVisibility(toRoot)
      return
    }
    if toRoot { isUserInteractionEnabled = true }
    coordinator.animate(alongsideTransition: { _ in
      self.alpha = toRoot ? 1 : 0
      self.transform = toRoot ? .identity : CGAffineTransform(translationX: 0, y: 24)
    }, completion: { context in
      let finalVisible = context.isCancelled ? !toRoot : toRoot
      self.applyVisibility(finalVisible)
    })
  }

  private func configureCompose() {
    var configuration: UIButton.Configuration
    if #available(iOS 26.0, *) {
      configuration = .glass()
    } else {
      configuration = .gray()
    }
    configuration.cornerStyle = .capsule
    configuration.baseForegroundColor = .label
    configuration.image = tabIcon(UIImage(systemName: "square.and.pencil"))
    composeButton.configuration = configuration
  }

  private func prepareItems() {
    let iconPath = Bundle.main.bundleURL.appendingPathComponent("assets/pull-request.png").path
    let pullRequestIcon = UIImage(contentsOfFile: iconPath)?.withRenderingMode(.alwaysTemplate)
    let labels = ["threads": "Chats", "pullRequests": "PRs", "usage": "Usage", "settings": "Settings"]
    let symbols = ["threads": "text.bubble", "usage": "chart.bar.xaxis", "settings": "gearshape"]
    for (tab, label) in labels {
      let icon = tab == "pullRequests" ? pullRequestIcon : UIImage(systemName: symbols[tab] ?? "circle")
      let item = UITabBarItem(title: nil, image: tabIcon(icon), tag: 0)
      item.accessibilityLabel = label
      item.accessibilityIdentifier = "workspace-tab-\(tab)"
      if tab == "threads" { item.selectedImage = tabIcon(UIImage(systemName: "text.bubble.fill")) }
      itemsByTab[tab] = item
    }
  }

  private func updateItems() {
    tabBar.items = tabs.enumerated().compactMap { index, tab in
      guard let item = itemsByTab[tab] else { return nil }
      item.tag = index
      return item
    }
    updateSelection()
  }

  private func layoutCompose(alongside frame: CGRect) {
    guard showsCompose, frame.height > 0 else { return }
    let row = convert(frame, from: tabBar)
    let size = row.height + 8
    composeButton.frame = CGRect(x: row.maxX + 16, y: row.midY - size / 2, width: size, height: size)
  }

  override func hitTest(_ point: CGPoint, with event: UIEvent?) -> UIView? {
    guard alpha > 0.05, isUserInteractionEnabled else { return nil }
    if showsCompose, let target = composeButton.hitTest(convert(point, to: composeButton), with: event) {
      return target
    }
    return tabBar.hitTest(convert(point, to: tabBar), with: event)
  }

  override func didMoveToWindow() {
    super.didMoveToWindow()
    updateSelection()
    if !tracksTransitions { applyVisibility(rootVisible) }
  }

  private func tabIcon(_ image: UIImage?) -> UIImage? {
    guard let image else { return nil }
    let canvas = CGSize(width: 28, height: 28)
    let scale = min(24 / image.size.width, 24 / image.size.height)
    let size = CGSize(width: image.size.width * scale, height: image.size.height * scale)
    return UIGraphicsImageRenderer(size: canvas).image { _ in
      image.draw(in: CGRect(x: (canvas.width - size.width) / 2, y: (canvas.height - size.height) / 2, width: size.width, height: size.height))
    }.withRenderingMode(.alwaysTemplate)
  }

  private func updateSelection() {
    guard let item = itemsByTab[selectedTab], tabBar.items?.contains(item) == true else { return }
    guard tabBar.selectedItem !== item else { return }
    tabBar.selectedItem = item
  }

  func tabBar(_ tabBar: UITabBar, didSelect item: UITabBarItem) {
    guard tabs.indices.contains(item.tag) else { return }
    onSelectionChange?(tabs[item.tag])
  }
}

final class T3NativeModule: ExactModule {
  private var probe: DeviceProbe?
  private var device = DeviceTraits(kind: "phone", rail: false, split: false, overlay: false, railEdge: "none")
  private weak var container: WorkspaceContainer?
  private var tabBars = NSHashTable<WorkspaceTabBarInstance>.weakObjects()
  private var backGuards: [ObjectIdentifier: NSKeyValueObservation] = [:]
  private lazy var attachmentPreview = MainActor.assumeIsolated { AttachmentPreview(context: context) }
  private lazy var voice = MainActor.assumeIsolated { ComposerVoice(context: context, changed: { [weak self] in self?.context.changed("voice") }) }
  private lazy var connections = WorkspaceConnections { [weak self] in
    self?.context.changed("connections")
  }

  override func call(_ request: [String: Any]) throws -> [String: Any] {
    if (request["op"] as? String)?.hasPrefix("voice.") == true {
      return try MainActor.assumeIsolated { try voice.call(request) }
    }
    if let operation = request["op"] as? String, operation.hasPrefix("attachments.") {
      return try MainActor.assumeIsolated {
        switch operation {
        case "attachments.dismiss": return try attachmentPreview.dismiss(request)
        case "attachments.update": return try attachmentPreview.update(request)
        case "attachments.selection": return try attachmentPreview.selection(request)
        default: throw ExactNativeRefusal("Unknown attachment preview operation.")
        }
      }
    }
    if (request["op"] as? String)?.hasPrefix("connections.") == true {
      return try MainActor.assumeIsolated { try connections.call(request) }
    }
    guard request["op"] as? String == "device" else { throw ExactNativeRefusal("t3 answers device") }
    return [
      "kind": device.kind,
      "rail": device.rail,
      "split": device.split,
      "overlay": device.overlay,
      "railEdge": device.railEdge,
    ]
  }

  override func destroy() {
    MainActor.assumeIsolated {
      attachmentPreview.end()
      voice.cancel()
      connections.destroy()
      backGuards.values.forEach { $0.invalidate() }
      backGuards.removeAll()
    }
  }

  override func later(_ request: [String: Any], reply: ExactReply) {
    if (request["op"] as? String)?.hasPrefix("voice.") == true {
      MainActor.assumeIsolated { voice.later(request, reply: reply) }
    } else if request["op"] as? String == "attachments.preview" {
      MainActor.assumeIsolated { attachmentPreview.present(request, reply: reply) }
    } else if let op = request["op"] as? String, op == "markdown.highlight" || op == "markdown.measureTable" {
      MarkdownHighlight.later(request, reply: reply)
    } else {
      MainActor.assumeIsolated { connections.later(request, reply: reply) }
    }
  }

  private lazy var toolbarFollower = ToolbarFollower(module: self)

  override func navigation(_ navigation: ExactNavigation) {
    MainActor.assumeIsolated { navigation.delegate = toolbarFollower }
  }

  override func tabContainer(_ contents: ExactTabContents) -> UIViewController? {
    MainActor.assumeIsolated {
      let container = WorkspaceContainer.make(contents)
      container?.apply(device)
      container?.onOverlaySidebarChanged = { [weak self] hidden in
        self?.notifyOverlaySidebar(hidden: hidden)
      }
      self.container = container
      return container
    }
  }

  fileprivate func registerTabBar(_ instance: WorkspaceTabBarInstance) {
    tabBars.add(instance)
  }

  fileprivate func notifyOverlaySidebar(hidden: Bool) {
    for bar in tabBars.allObjects {
      bar.emitSidebar(hidden: hidden)
    }
  }

  fileprivate func followNavigationTransition(toRoot: Bool, coordinator: UIViewControllerTransitionCoordinator?) {
    guard !device.split && !device.rail else { return }
    for bar in tabBars.allObjects {
      bar.followTransition(toRoot: toRoot, coordinator: coordinator)
    }
  }

  fileprivate var currentDevice: DeviceTraits { device }

  override func window(_ window: ExactWindow) {
    MainActor.assumeIsolated {
      guard let host = context.sessionView as? UIView else { return }
      if probe?.superview !== host {
        probe?.removeFromSuperview()
        let probe = DeviceProbe { [weak self] traits in
          guard let self, self.device != traits else { return }
          self.device = traits
          self.container?.apply(traits)
          self.toolbarFollower.updateKeyboardDismissItems()
          self.context.changed("device")
        }
        probe.frame = host.bounds
        probe.autoresizingMask = [.flexibleWidth, .flexibleHeight]
        host.addSubview(probe)
        self.probe = probe
        window.owns(view: probe, "device probe: hinge and vertical bar edge")
      }
      probe?.publish()
    }
  }

  override func windowEnded(_ window: ExactWindow) {
    MainActor.assumeIsolated {
      attachmentPreview.end()
      voice.cancel()
      probe?.removeFromSuperview()
      probe = nil
    }
  }

  private func installBackGuard(on controller: UIViewController, hidesBack: Bool) {
    let key = ObjectIdentifier(controller)
    backGuards.removeValue(forKey: key)?.invalidate()
    let item = controller.navigationItem
    item.hidesBackButton = hidesBack
    if hidesBack {
      item.leftItemsSupplementBackButton = false
      // Exact's NavigationBarIOS re-writes hidesBackButton on every sync without re-running routeHatch.
      // Guard it on split detail roots so a rogue Back button never appears on the Duo rail.
      let observation = item.observe(\.hidesBackButton, options: [.new]) { item, change in
        if change.newValue == false {
          item.hidesBackButton = true
          item.leftItemsSupplementBackButton = false
        }
      }
      backGuards[key] = observation
    } else {
      item.leftItemsSupplementBackButton = true
    }
  }

  override func route(_ route: ExactRoute) {
    MainActor.assumeIsolated {
      let item = route.controller.navigationItem
      let style = route.data[.workspaceHeader]
      let isPage = style == "page"
      configureWorkspacePageTitle(item, bar: route.controller.navigationController?.navigationBar, isPage: isPage)
      if #available(iOS 26.0, *), let subtitle = route.data[.reviewSubtitle] {
        item.subtitle = subtitle.isEmpty ? nil : subtitle
      }
      item.backButtonDisplayMode = .minimal
      let hidesBack = route.data[.hidesBack] == "true"
      installBackGuard(on: route.controller, hidesBack: hidesBack)
      if let sidebar = route.data[.sidebar] { container?.setSidebarHidden(sidebar == "hidden") }
      #if canImport(UIKit)
      if #available(iOS 27.1, *), style != "settings-sheet" {
        // Leading items belong to their own column; only trailing items move to the Duo rail.
        item.leftBarButtonItems?.forEach { $0.axisBehavior = .horizontalOnly }
      }
      #endif
      guard style == "brand" || style == "editor" || style == "page" || style == "settings-sheet" else { return }
      if style == "settings-sheet" {
        item.rightBarButtonItems?.first { $0.accessibilityIdentifier == "save-settings" }?.tintColor = UIColor {
          $0.userInterfaceStyle == .dark
            ? UIColor(white: 245 / 255, alpha: 1)
            : UIColor(red: 39 / 255, green: 39 / 255, blue: 42 / 255, alpha: 1)
        }
      }
      if style != "settings-sheet" {
        item.style = .editor
        if #available(iOS 27.2, *) { item.titleAlignment = .leading }
      }
      let toolbarSearch = route.data[.searchPlacement] == "toolbar"
      let buttonSearch = route.data[.searchPlacement] == "button"
      if style == "brand" {
        let title = item.titleView as? WorkspaceBrandTitleView ?? WorkspaceBrandTitleView(frame: .zero)
        let searchButtonCount = item.searchController != nil && route.data[.searchPlacement] != "integrated" ? 1 : 0
        let itemCount = (item.leftBarButtonItems?.count ?? 0) + (item.rightBarButtonItems?.count ?? 0) + searchButtonCount
        let availableWidth = max(140, route.controller.view.bounds.width - 36 - CGFloat(itemCount) * 48)
        title.preferredWidth = availableWidth
        title.frame = CGRect(origin: .zero, size: title.intrinsicContentSize)
        title.stageName = route.data[.brandStage] ?? "DEV"
        title.sectionTitle = item.title?.isEmpty == false ? item.title! : "Chats"
        item.titleView = title
        route.owns(view: title, "T3 wordmark and build-stage title")
      }
      if let search = item.searchController {
        search.hidesNavigationBarDuringPresentation = false
        search.obscuresBackgroundDuringPresentation = false
        search.searchBar.autocapitalizationType = .none
        item.hidesSearchBarWhenScrolling = false
        if #available(iOS 26.0, *) {
          // Keep the Search button in this screen's own navigation bar rather than delegating it to the hidden UITabBarController tabBar.
          item.searchBarPlacementAllowsExternalIntegration = false
          let integrated = route.data[.searchPlacement] == "integrated" || toolbarSearch || style == "settings-sheet"
          item.preferredSearchBarPlacement = integrated ? .integrated : .integratedButton
          item.searchBarPlacementAllowsToolbarIntegration = integrated
          let placement = item.searchBarPlacementBarButtonItem
          let sheet = style == "settings-sheet"
          let compactSheet = sheet && (route.controller.traitCollection.horizontalSizeClass == .compact || !self.device.rail)
          let filterId = "model-filters-button"
          let existing = route.controller.toolbarItems ?? []
          let filter = item.rightBarButtonItems?.first { $0.accessibilityIdentifier == filterId }
            ?? existing.first { $0.accessibilityIdentifier == filterId }
          var toolbar = existing.filter {
            $0 !== placement && $0.accessibilityIdentifier != filterId && $0.accessibilityIdentifier != "settings-search-space"
          }
          if compactSheet {
            if let filter {
              item.rightBarButtonItems = item.rightBarButtonItems?.filter { $0 !== filter }
              toolbar.append(filter)
            }
            if !self.device.rail {
              let space = UIBarButtonItem(barButtonSystemItem: .fixedSpace, target: nil, action: nil)
              space.width = 8
              space.accessibilityIdentifier = "settings-search-space"
              toolbar.append(space)
            }
            toolbar.append(placement)
          } else if sheet {
            if let filter, !(item.rightBarButtonItems ?? []).contains(where: { $0 === filter }) {
              item.rightBarButtonItems = [filter] + (item.rightBarButtonItems ?? [])
            }
          } else if integrated {
            toolbar.append(placement)
          }
          // On folded Duo, place a dedicated glass magnifyingglass button on the vertical rail to activate search.
          if buttonSearch && self.device.kind == "duo-folded" {
            search.searchBar.showsCancelButton = false
            var right = (item.rightBarButtonItems ?? []).filter { $0.accessibilityIdentifier != "workspace-folded-search" }
            let trigger = UIBarButtonItem(
              image: UIImage(systemName: "magnifyingglass"),
              primaryAction: UIAction { [weak search] _ in
                guard let search else { return }
                if search.isActive {
                  search.isActive = false
                } else {
                  search.isActive = true
                  DispatchQueue.main.async {
                    search.searchBar.searchTextField.becomeFirstResponder()
                  }
                }
              }
            )
            trigger.accessibilityIdentifier = "workspace-folded-search"
            trigger.accessibilityLabel = search.searchBar.placeholder ?? "Search"
            right.append(trigger)
            item.rightBarButtonItems = right
          } else if let right = item.rightBarButtonItems, right.contains(where: { $0.accessibilityIdentifier == "workspace-folded-search" }) {
            item.rightBarButtonItems = right.filter { $0.accessibilityIdentifier != "workspace-folded-search" }
          }
          route.controller.toolbarItems = toolbar.isEmpty ? nil : toolbar
          if let navigation = route.navigation?.controller ?? route.controller.navigationController,
             navigation.topViewController == nil || navigation.topViewController === route.controller {
            navigation.setToolbarHidden(toolbar.isEmpty, animated: false)
          }
        }
      } else if #available(iOS 26.0, *), route.controller.toolbarItems != nil {
        route.controller.toolbarItems = nil
        route.navigation?.controller.setToolbarHidden(true, animated: false)
      }
      toolbarFollower.track(route.controller)
    }
  }

  override class var views: [String: ExactNativeFactory] {
    [
      "workspace-tab-bar": ExactNativeFactory(for: T3NativeModule.self) { module, props, events in
        let instance = WorkspaceTabBarInstance(props: props, events: events)
        module.registerTabBar(instance)
        return instance
      },
      "workspace-composer-metrics": ExactNativeFactory { props, events in
        ComposerMetricsInstance(props: props, events: events)
      },
      "workspace-composer-editor": ExactNativeFactory(for: T3NativeModule.self) { module, props, events in
        ComposerEditorInstance(props: props, events: events, temporary: module.context.temporary)
      },
      "workspace-filter-menu": ExactNativeFactory { props, events in
        try WorkspaceFilterMenuInstance(props: props, events: events)
      },
      "workspace-usage-chart": ExactNativeFactory { props, events in
        try UsageChartInstance(props: props, events: events)
      },
      "workspace-tool-label": ExactNativeFactory { props, events in
        ToolLabelInstance(props: props, events: events)
      },
      "workspace-markdown-table": ExactNativeFactory { props, events in
        try MarkdownTableInstance(props: props, events: events)
      },
      "workspace-working-island": ExactNativeFactory { props, events in
        WorkingIslandInstance(props: props, events: events)
      },
      "workspace-thread-scroll": ExactNativeFactory { props, events in
        ThreadScrollObserverInstance(props: props, events: events)
      },
    ]
  }
}

let exactModule: ExactModule.Type = T3NativeModule.self

final class WorkspaceTabBarInstance: ExactNativeInstance {
  private let bar = T3SidebarTabBarView(frame: .zero)

  init(props: [String: String], events: ExactNativeEvents) {
    super.init(events: events)
    bar.onSelectionChange = { events.message("tab:\($0)") }
    bar.onCompose = { events.message("compose") }
    apply(props)
    events.intrinsicSize(CGSize(width: 402, height: 128))
  }

  override var view: ExactNativeView { bar }

  override func setProps(_ props: [String: String]) throws {
    apply(props)
  }

  func emitSidebar(hidden: Bool) {
    events.message(hidden ? "sidebar:hidden" : "sidebar:shown")
  }

  func followTransition(toRoot: Bool, coordinator: UIViewControllerTransitionCoordinator?) {
    bar.followTransition(toRoot: toRoot, coordinator: coordinator)
  }

  private func apply(_ props: [String: String]) {
    bar.selectedTab = props["selected-tab"] ?? "threads"
    bar.compact = props["compact"] == "true"
    bar.showsCompose = props["shows-compose"] == "true"
    bar.tracksTransitions = props["tracks-transitions"] == "true"
    bar.rootVisible = props["root-visible"] != "false"
    bar.appearance = props["appearance"] ?? "system"
    if let hex = props["selected-color"]?.replacingOccurrences(of: "#", with: ""),
       let rgb = UInt32(hex, radix: 16) {
      bar.selectedColor = UIColor(red: CGFloat((rgb >> 16) & 255) / 255,
                                 green: CGFloat((rgb >> 8) & 255) / 255,
                                 blue: CGFloat(rgb & 255) / 255, alpha: 1)
    } else {
      bar.selectedColor = UIColor { $0.userInterfaceStyle == .dark
        ? UIColor(red: 52 / 255, green: 107 / 255, blue: 241 / 255, alpha: 1)
        : UIColor(red: 27 / 255, green: 78 / 255, blue: 216 / 255, alpha: 1) }
    }
  }
}

struct DeviceTraits: Equatable {
  var kind: String
  var rail: Bool
  /// A list and its detail share a split view (tile on landscape Duo, overlay drawer on portrait Duo).
  var split: Bool
  /// Portrait unfolded Duo uses an overlay sidebar drawer with floating tab bar inside the sidebar.
  var overlay: Bool
  /// Edge hosting the Duo vertical bar ("none", "left", or "right").
  var railEdge: String
}

// Mirrors the Expo app's layout metrics: a hinge marks a Duo, usable width & vertical bar determine split vs overlay.
private final class DeviceProbe: UIView {
  private let onChange: (DeviceTraits) -> Void
  private var hasHinge = false

  init(onChange: @escaping (DeviceTraits) -> Void) {
    self.onChange = onChange
    super.init(frame: .zero)
    isUserInteractionEnabled = false
    isHidden = true
    isAccessibilityElement = false
    registerForTraitChanges([UITraitHorizontalSizeClass.self, UITraitVerticalSizeClass.self]) { (view: DeviceProbe, _: UITraitCollection) in
      view.publish()
    }
    #if canImport(UIKit)
    if #available(iOS 27.1, *) {
      addInteraction(UIHingeInteraction { [weak self] _, update in
        guard let self, update.hinge != nil, !self.hasHinge else { return }
        self.hasHinge = true
        self.publish()
      })
      registerForTraitChanges(UITraitCollection.systemTraitsAffectingVerticalBarEdge) { (view: DeviceProbe, _: UITraitCollection) in
        view.publish()
      }
    }
    #endif
  }

  required init?(coder: NSCoder) { fatalError("init(coder:) is unavailable") }

  override func didMoveToWindow() {
    super.didMoveToWindow()
    publish()
  }

  override func layoutSubviews() {
    super.layoutSubviews()
    publish()
  }

  func publish() {
    guard let host = superview, window != nil else { return }
    var rail = false
    var railEdge = "none"
    #if canImport(UIKit)
    if #available(iOS 27.1, *) {
      let edge = traitCollection.verticalBarEdge
      rail = edge != .unspecified
      if edge == .leading { railEdge = "left" }
      else if edge == .trailing { railEdge = "right" }
    }
    #endif
    let unfolded = traitCollection.horizontalSizeClass == .regular
    let usableWidth = host.bounds.width - host.safeAreaInsets.left - host.safeAreaInsets.right
    let height = host.bounds.height
    let split = hasHinge && unfolded && usableWidth >= 600 && height >= 400
    let overlay = split && !rail
    onChange(DeviceTraits(
      kind: hasHinge ? (unfolded ? "duo-unfolded" : "duo-folded") : "phone",
      rail: rail,
      split: split,
      overlay: overlay,
      railEdge: railEdge))
  }
}

/// Manages toolbar visibility, smooth phone floating tab bar transitions, and Duo vertical-bar keyboard dismiss.
private final class ToolbarFollower: NSObject, UINavigationControllerDelegate {
  private weak var module: T3NativeModule?
  private weak var activeController: UIViewController?
  private var keyboardVisible = false
  private var observers: [NSObjectProtocol] = []

  init(module: T3NativeModule) {
    self.module = module
    super.init()
    observers = [
      NotificationCenter.default.addObserver(forName: UIResponder.keyboardWillShowNotification, object: nil, queue: .main) { [weak self] _ in
        self?.keyboardVisible = true
        self?.updateKeyboardDismissItems()
      },
      NotificationCenter.default.addObserver(forName: UIResponder.keyboardWillHideNotification, object: nil, queue: .main) { [weak self] _ in
        self?.keyboardVisible = false
        self?.updateKeyboardDismissItems()
      },
    ]
  }

  deinit {
    observers.forEach(NotificationCenter.default.removeObserver)
  }

  func track(_ controller: UIViewController) {
    if controller.navigationController?.topViewController === controller {
      activeController = controller
      applyKeyboardDismiss(on: controller)
    }
  }

  func updateKeyboardDismissItems() {
    if let controller = activeController {
      applyKeyboardDismiss(on: controller)
    }
  }

  private func applyKeyboardDismiss(on controller: UIViewController) {
    let item = controller.navigationItem
    let existing = item.rightBarButtonItems ?? []
    let cleaned = existing.filter {
      $0.accessibilityIdentifier != "workspace-dismiss-keyboard"
        && $0.accessibilityIdentifier != "workspace-dismiss-keyboard-space"
    }
    let needsDismiss = keyboardVisible && module?.currentDevice.rail == true
    guard needsDismiss else {
      if cleaned.count != existing.count { item.rightBarButtonItems = cleaned }
      return
    }
    let dismiss = UIBarButtonItem(
      image: UIImage(systemName: "keyboard.chevron.compact.down"),
      primaryAction: UIAction { _ in
        UIApplication.shared.sendAction(#selector(UIResponder.resignFirstResponder), to: nil, from: nil, for: nil)
      }
    )
    dismiss.accessibilityIdentifier = "workspace-dismiss-keyboard"
    dismiss.accessibilityLabel = "Dismiss keyboard"
    let space = UIBarButtonItem(barButtonSystemItem: .flexibleSpace, target: nil, action: nil)
    space.accessibilityIdentifier = "workspace-dismiss-keyboard-space"
    item.rightBarButtonItems = [dismiss, space] + cleaned
  }

  func navigationController(_ navigationController: UINavigationController, willShow viewController: UIViewController, animated: Bool) {
    activeController = viewController
    let hidden = viewController.toolbarItems?.isEmpty ?? true
    if navigationController.isToolbarHidden != hidden {
      navigationController.setToolbarHidden(hidden, animated: animated)
    }
    let isRoot = navigationController.viewControllers.first === viewController
    module?.followNavigationTransition(toRoot: isRoot, coordinator: navigationController.transitionCoordinator)
    applyKeyboardDismiss(on: viewController)
  }
}
