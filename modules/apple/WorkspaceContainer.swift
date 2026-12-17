import UIKit

/// The workspace tabs. A list tab and its detail tab share one native tab: side by side in a
/// tile split on landscape unfolded Duo, overlay drawer in portrait unfolded Duo, and single column elsewhere.
final class WorkspaceContainer: UITabBarController, UITabBarControllerDelegate {
  private let contents: ExactTabContents
  private var groups: [[Int]] = []
  private var pairs: [WorkspacePair] = []
  private var traits = DeviceTraits(kind: "phone", rail: false, split: false, overlay: false, railEdge: "none")
  var onOverlaySidebarChanged: ((Bool) -> Void)?

  static func make(_ contents: ExactTabContents) -> WorkspaceContainer? {
    let names = contents.tabs.map { $0.name.replacingOccurrences(of: "panel-", with: "") }
    guard Set(names).isSuperset(of: ["threads", "threadDetail", "pullRequests", "pullRequestDetail", "settings", "settingsDetail"]) else { return nil }
    return WorkspaceContainer(contents, names: names)
  }

  private init(_ contents: ExactTabContents, names: [String]) {
    self.contents = contents
    super.init(nibName: nil, bundle: nil)
    let details = [
      "threads": "threadDetail",
      "pullRequests": "pullRequestDetail",
      "settings": "settingsDetail",
    ]
    var children: [UIViewController] = []
    for (index, name) in names.enumerated() where !details.values.contains(name) {
      let primary = contents.tabs[index].controller
      let child: UIViewController
      if let detail = details[name].flatMap(names.firstIndex(of:)) {
        let pair = WorkspacePair(primary: primary, secondary: contents.tabs[detail].controller)
        pair.onDisplayModeHiddenChanged = { [weak self] hidden in
          self?.onOverlaySidebarChanged?(hidden)
        }
        pairs.append(pair)
        groups.append([index, detail])
        child = pair
      } else {
        groups.append([index])
        child = WorkspaceColumn(primary)
      }
      child.tabBarItem = tabItem(name: name, tag: children.count)
      children.append(child)
    }
    delegate = self
    if #available(iOS 18.0, *) { mode = .tabBar }
    if #available(iOS 26.0, *) { tabBarMinimizeBehavior = .never }
    contents.onSelect = { [weak self] _ in self?.showSelection() }
    setViewControllers(children, animated: false)
  }

  required init?(coder: NSCoder) { fatalError("init(coder:) is unavailable") }

  override func viewDidLoad() {
    super.viewDidLoad()
    tabBar.tintColor = UIColor { $0.userInterfaceStyle == .dark
      ? UIColor(red: 52 / 255, green: 107 / 255, blue: 241 / 255, alpha: 1)
      : UIColor(red: 27 / 255, green: 78 / 255, blue: 216 / 255, alpha: 1) }
    view.tintColor = tabBar.tintColor
  }

  override func didMove(toParent parent: UIViewController?) {
    super.didMove(toParent: parent)
    if parent != nil { showSelection() }
  }

  override func viewDidLayoutSubviews() {
    super.viewDidLayoutSubviews()
    updateTabBar()
  }

  func apply(_ traits: DeviceTraits) {
    self.traits = traits
    pairs.forEach { $0.apply(split: traits.split, overlay: traits.overlay) }
    updateTabBar()
  }

  func setSidebarHidden(_ hidden: Bool) {
    pairs.forEach { $0.sidebarHidden = hidden }
  }

  private func updateTabBar() {
    // Hiding before attachment leaves UIKit's children with the visible bar's safe area.
    guard viewIfLoaded?.window != nil else { return }
    if #available(iOS 18.0, *) {
      if isTabBarHidden == traits.rail { setTabBarHidden(!traits.rail, animated: false) }
    } else {
      tabBar.isHidden = !traits.rail
    }
  }

  private func normalizedRailIcon(_ image: UIImage?) -> UIImage? {
    guard let image else { return nil }
    let canvas = CGSize(width: 28, height: 28)
    let scale = min(22 / max(1, image.size.width), 22 / max(1, image.size.height))
    let size = CGSize(width: image.size.width * scale, height: image.size.height * scale)
    return UIGraphicsImageRenderer(size: canvas).image { _ in
      image.draw(in: CGRect(x: (canvas.width - size.width) / 2, y: (canvas.height - size.height) / 2, width: size.width, height: size.height))
    }.withRenderingMode(.alwaysTemplate)
  }

  private func tabItem(name: String, tag: Int) -> UITabBarItem {
    let labels = ["threads": "Chats", "pullRequests": "PRs", "usage": "Usage", "settings": "Settings"]
    let symbols = ["threads": "text.bubble", "usage": "chart.bar.xaxis", "settings": "gearshape"]
    let image: UIImage?
    if name == "pullRequests" {
      let url = Bundle.main.bundleURL.appendingPathComponent("assets/pull-request.png")
      let raw = (try? Data(contentsOf: url)).flatMap { UIImage(data: $0, scale: 3) }?.withRenderingMode(.alwaysTemplate)
      image = normalizedRailIcon(raw)
    } else {
      image = UIImage(systemName: symbols[name] ?? "circle")
    }
    let item = UITabBarItem(title: nil, image: image, tag: tag)
    item.accessibilityLabel = labels[name] ?? name
    item.accessibilityIdentifier = "workspace-tab-\(name)"
    if name == "threads" { item.selectedImage = UIImage(systemName: "text.bubble.fill") }
    return item
  }

  private func showSelection() {
    guard parent != nil else { return }
    guard let group = groups.firstIndex(where: { $0.contains(contents.selected) }) else { return }
    if selectedIndex != group { selectedIndex = group }
  }

  func tabBarController(_ tabBarController: UITabBarController, shouldSelect viewController: UIViewController) -> Bool {
    guard contents.isLive, let group = viewControllers?.firstIndex(where: { $0 === viewController }),
          let primary = groups[group].first else { return false }
    // Exact queues the press. Accept a switch now so UIKit doesn't animate back
    // before the router catches up. Only Exact should handle a reselect, since
    // UIKit would also pop the visible navigation stack.
    contents.select(primary)
    return selectedViewController !== viewController
  }

  func tabBarController(_ tabBarController: UITabBarController,
                        animationControllerForTransitionFrom fromVC: UIViewController,
                        to toVC: UIViewController) -> UIViewControllerAnimatedTransitioning? {
    guard traits.rail, let group = viewControllers?.firstIndex(where: { $0 === toVC }),
          !groups[group].contains(contents.selected) else { return nil }
    // A previously visited tab is ready for UIKit to display immediately.
    let columns = groups[group].prefix(traits.split ? 2 : 1)
    let needsRoutes = columns.contains { index in
      (contents.tabs[index].controller as? UINavigationController)?.viewControllers.isEmpty == true
    }
    return needsRoutes ? WorkspaceTabChange() : nil
  }
}

/// Let UIKit move the rail immediately, but keep the outgoing page until the
/// queued tab press has built the destination's routes on the main queue.
private final class WorkspaceTabChange: NSObject, UIViewControllerAnimatedTransitioning {
  func transitionDuration(using transitionContext: UIViewControllerContextTransitioning?) -> TimeInterval { 0 }

  func animateTransition(using context: UIViewControllerContextTransitioning) {
    guard let destination = context.viewController(forKey: .to), let view = context.view(forKey: .to) else {
      context.completeTransition(false)
      return
    }
    // Give the destination the rail's safe area before Exact lays out its first route.
    view.frame = context.finalFrame(for: destination)
    context.containerView.insertSubview(view, at: 0)
    view.layoutIfNeeded()
    DispatchQueue.main.async {
      // Keep the old page in front while UIKit commits the route's first layout.
      CATransaction.begin()
      CATransaction.setCompletionBlock {
        context.completeTransition(!context.transitionWasCancelled)
      }
      view.layoutIfNeeded()
      CATransaction.commit()
    }
  }
}

private final class WorkspaceColumn: UIViewController {
  private let stack: UIViewController

  init(_ stack: UIViewController) {
    self.stack = stack
    super.init(nibName: nil, bundle: nil)
  }

  required init?(coder: NSCoder) { fatalError("init(coder:) is unavailable") }

  override func viewDidLoad() {
    super.viewDidLoad()
    addChild(stack)
    stack.view.frame = view.bounds
    stack.view.autoresizingMask = [.flexibleWidth, .flexibleHeight]
    view.addSubview(stack.view)
    stack.didMove(toParent: self)
  }
}

private final class WorkspacePair: UIViewController, UISplitViewControllerDelegate {
  private let primary: UIViewController
  private let secondary: UIViewController
  private let split = UISplitViewController(style: .doubleColumn)
  private var mounted: UIViewController?
  private var showsSplit = false
  private var usesOverlay = false
  private var syncingDisplayMode = false
  var onDisplayModeHiddenChanged: ((Bool) -> Void)?
  var sidebarHidden = false {
    didSet { if sidebarHidden != oldValue { updateDisplayMode() } }
  }

  init(primary: UIViewController, secondary: UIViewController) {
    self.primary = primary
    self.secondary = secondary
    super.init(nibName: nil, bundle: nil)
    split.delegate = self
    split.preferredSplitBehavior = .tile
    split.displayModeButtonVisibility = .never
    split.presentsWithGesture = false
    // UIKit's own collapse would merge the two Exact-owned route stacks into one.
    split.traitOverrides.horizontalSizeClass = .regular
    updateDisplayMode()
  }

  required init?(coder: NSCoder) { fatalError("init(coder:) is unavailable") }

  override func viewDidLoad() {
    super.viewDidLoad()
    updateColumns()
  }

  override func viewIsAppearing(_ animated: Bool) {
    super.viewIsAppearing(animated)
    showRequestedOverlay()
  }

  private func showRequestedOverlay() {
    // A newly mounted overlay starts secondary-only even with a visible sidebar
    // requested. Keep the tab that opened it and its siblings in reach.
    guard usesOverlay, !sidebarHidden, split.displayMode != .oneOverSecondary else { return }
    UIView.performWithoutAnimation {
      split.view.layoutIfNeeded()
      split.show(.primary)
      split.view.layoutIfNeeded()
    }
  }

  func apply(split showsSplit: Bool, overlay usesOverlay: Bool) {
    let splitChanged = self.showsSplit != showsSplit
    let overlayChanged = self.usesOverlay != usesOverlay
    guard splitChanged || overlayChanged else { return }
    self.showsSplit = showsSplit
    self.usesOverlay = usesOverlay
    if overlayChanged {
      applySplitBehavior()
    }
    // An unvisited tab also needs the current pose before its first appearance.
    updateDisplayMode()
    if splitChanged, isViewLoaded {
      updateColumns()
    }
    if isViewLoaded { updateColumnWidth() }
    // The hinge can be reported after the first tab has already appeared.
    if viewIfLoaded?.window != nil { showRequestedOverlay() }
  }

  private func applySplitBehavior() {
    split.preferredSplitBehavior = usesOverlay ? .overlay : .tile
    split.presentsWithGesture = usesOverlay
  }

  override func viewDidLayoutSubviews() {
    super.viewDidLayoutSubviews()
    updateColumnWidth()
  }

  private func updateColumnWidth() {
    let width: CGFloat
    if usesOverlay {
      width = min(350, max(280, (view.bounds.width - 60).rounded()))
    } else {
      width = min(380, max(280, (view.bounds.width * 0.32).rounded()))
    }
    guard abs(split.preferredPrimaryColumnWidth - width) >= 1 else { return }
    // UIKit keeps its automatic fraction unless both edges agree with the preference.
    split.minimumPrimaryColumnWidth = width
    split.maximumPrimaryColumnWidth = width
    split.preferredPrimaryColumnWidth = width
  }

  private func updateDisplayMode() {
    syncingDisplayMode = true
    defer { syncingDisplayMode = false }
    if usesOverlay {
      split.preferredDisplayMode = sidebarHidden ? .secondaryOnly : .oneOverSecondary
    } else {
      split.preferredDisplayMode = sidebarHidden ? .secondaryOnly : .oneBesideSecondary
    }
  }

  func splitViewController(_ svc: UISplitViewController, willChangeTo displayMode: UISplitViewController.DisplayMode) {
    // The initial secondary-only callback isn't a dismissal by the user.
    guard !syncingDisplayMode, usesOverlay, svc.displayMode != displayMode else { return }
    let hidden = displayMode == .secondaryOnly
    if sidebarHidden != hidden {
      sidebarHidden = hidden
      onDisplayModeHiddenChanged?(hidden)
    }
  }

  private func updateColumns() {
    let next: UIViewController = showsSplit ? split : primary
    guard mounted !== next else { return }
    if let mounted {
      if mounted === split {
        split.setViewController(nil, for: .primary)
        split.setViewController(nil, for: .secondary)
      }
      mounted.willMove(toParent: nil)
      mounted.view.removeFromSuperview()
      mounted.removeFromParent()
    }
    if showsSplit {
      applySplitBehavior()
      split.setViewController(primary, for: .primary)
      split.setViewController(secondary, for: .secondary)
    }
    // The list's search toolbar follows its top route; a route moved between stacks left it hidden.
    let toolbarItems = (primary as? UINavigationController)?.topViewController?.toolbarItems
    (primary as? UINavigationController)?.setToolbarHidden(toolbarItems?.isEmpty ?? true, animated: false)
    mounted = next
    addChild(next)
    next.view.frame = view.bounds
    next.view.autoresizingMask = [.flexibleWidth, .flexibleHeight]
    view.addSubview(next.view)
    next.didMove(toParent: self)
  }
}
