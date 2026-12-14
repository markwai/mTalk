import ExpoModulesCore
import ObjectiveC.runtime
import UIKit

/// Preserves UINavigationController's interactive pop gestures when a screen visually hides its
/// back button while scrolling (for example, the folded iPhone Duo's auto-hiding thread rail).
/// UIKit's default interactive-pop delegate rejects touches via a private receive-event hook
/// whenever `hidesBackButton` is true, even though `gestureRecognizerShouldBegin:` still allows
/// the transition.
final class T3BackSwipeView: ExpoView {
  var allowWhenBackHidden = false {
    didSet {
      guard allowWhenBackHidden != oldValue else { return }
      syncRegistration()
    }
  }

  private var registeredBridges: [T3BackSwipeBridge] = []
  private(set) weak var ownerViewController: UIViewController?

  required init(appContext: AppContext? = nil) {
    super.init(appContext: appContext)
    isUserInteractionEnabled = false
    isHidden = true
  }

  deinit {
    if Thread.isMainThread {
      MainActor.assumeIsolated { detach() }
    } else {
      let bridges = registeredBridges
      DispatchQueue.main.async {
        for bridge in bridges {
          bridge.pruneIfEmpty()
        }
      }
    }
  }

  override func didMoveToWindow() {
    super.didMoveToWindow()
    syncRegistration()
  }

  override func didMoveToSuperview() {
    super.didMoveToSuperview()
    syncRegistration()
  }

  override func layoutSubviews() {
    super.layoutSubviews()
    syncRegistration()
  }

  private func syncRegistration() {
    guard
      window != nil,
      allowWhenBackHidden,
      let (owner, navs) = resolvePoppableNavigationAncestors(),
      !navs.isEmpty
    else {
      detach()
      return
    }
    let alreadyRegistered =
      ownerViewController === owner &&
      registeredBridges.count == navs.count &&
      zip(registeredBridges, navs).allSatisfy { $0.navigationController === $1 }
    if alreadyRegistered {
      return
    }
    detach()
    ownerViewController = owner
    registeredBridges = navs.map { nav in
      let bridge = T3BackSwipeBridge.forNavigationController(nav)
      bridge.add(self)
      return bridge
    }
  }

  private func detach() {
    for bridge in registeredBridges {
      bridge.remove(self)
    }
    registeredBridges.removeAll()
    ownerViewController = nil
  }

  /// Finds this view's owning view controller and every enclosing UINavigationController that
  /// currently has a poppable stack with this view's owner as its leaf.
  /// In a collapsed UISplitViewController (such as folded iPhone Duo), the detail screen sits in
  /// a single-item secondary UINavigationController pushed onto the primary UINavigationController,
  /// so the primary navigation controller owns the pop gesture.
  private func resolvePoppableNavigationAncestors() -> (UIViewController, [UINavigationController])? {
    var responder: UIResponder? = next
    var nearestVC: UIViewController?
    while let current = responder {
      if let vc = current as? UIViewController {
        nearestVC = vc
        break
      }
      responder = current.next
    }
    guard let owner = nearestVC else { return nil }
    var candidates: [UINavigationController] = []
    func appendNav(_ nav: UINavigationController?) {
      guard let nav, !candidates.contains(where: { $0 === nav }) else { return }
      candidates.append(nav)
    }
    var cursor: UIViewController? = owner
    while let current = cursor {
      if let nav = current as? UINavigationController {
        appendNav(nav)
      } else {
        appendNav(current.navigationController)
      }
      if let split = current as? UISplitViewController, split.isCollapsed {
        appendNav(split.viewController(for: .primary) as? UINavigationController)
        appendNav(split.viewController(for: .compact) as? UINavigationController)
        for child in split.viewControllers {
          appendNav(child as? UINavigationController)
        }
      }
      cursor = current.parent
    }
    let poppable = candidates.filter { nav in
      nav.viewControllers.count >= 2 && T3BackSwipeBridge.isPoppableLeaf(owner, in: nav)
    }
    return (owner, poppable)
  }
}

@MainActor
private final class T3BackSwipeBridge {
  private static var associatedKey: UInt8 = 0

  static func forNavigationController(_ navigationController: UINavigationController) -> T3BackSwipeBridge {
    if let existing = objc_getAssociatedObject(navigationController, &associatedKey) as? T3BackSwipeBridge {
      return existing
    }
    let bridge = T3BackSwipeBridge(navigationController: navigationController)
    objc_setAssociatedObject(navigationController, &associatedKey, bridge, .OBJC_ASSOCIATION_RETAIN_NONATOMIC)
    return bridge
  }

  static func isPoppableLeaf(_ ownerVC: UIViewController, in nav: UINavigationController) -> Bool {
    guard let topVC = nav.topViewController else { return false }
    if let immediateNav = ownerVC.navigationController, immediateNav.topViewController !== ownerVC {
      return false
    }
    var cursor: UIViewController? = ownerVC
    while let current = cursor {
      if current === topVC {
        if let nestedNav = topVC as? UINavigationController, nestedNav.viewControllers.count > 1 {
          return false
        }
        return true
      }
      if let nestedNav = current as? UINavigationController, nestedNav.viewControllers.count > 1 {
        return false
      }
      cursor = current.parent
    }
    return false
  }

  private(set) weak var navigationController: UINavigationController?
  private let views = NSHashTable<T3BackSwipeView>.weakObjects()
  private var edgeProxy: T3BackSwipeGestureProxy?
  private var contentProxy: T3BackSwipeGestureProxy?

  private init(navigationController: UINavigationController) {
    self.navigationController = navigationController
  }

  func add(_ view: T3BackSwipeView) {
    views.add(view)
    installProxiesIfNeeded()
  }

  func remove(_ view: T3BackSwipeView) {
    views.remove(view)
    pruneIfEmpty()
  }

  func pruneIfEmpty() {
    if views.allObjects.isEmpty {
      uninstallProxies()
    }
  }

  private func installProxiesIfNeeded() {
    guard let nav = navigationController else { return }
    if let edge = nav.interactivePopGestureRecognizer {
      if edgeProxy == nil || edge.delegate !== edgeProxy {
        let proxy = T3BackSwipeGestureProxy(bridge: self, originalDelegate: edge.delegate)
        edgeProxy = proxy
        edge.delegate = proxy
      }
    }
    if #available(iOS 26.0, *), let content = nav.interactiveContentPopGestureRecognizer {
      if contentProxy == nil || content.delegate !== contentProxy {
        let proxy = T3BackSwipeGestureProxy(bridge: self, originalDelegate: content.delegate)
        contentProxy = proxy
        content.delegate = proxy
      }
    }
  }

  private func uninstallProxies() {
    guard let nav = navigationController else { return }
    if let edge = nav.interactivePopGestureRecognizer, let proxy = edgeProxy, edge.delegate === proxy {
      edge.delegate = proxy.originalDelegate
    }
    edgeProxy = nil
    if #available(iOS 26.0, *), let content = nav.interactiveContentPopGestureRecognizer {
      if let proxy = contentProxy, content.delegate === proxy {
        content.delegate = proxy.originalDelegate
      }
    }
    contentProxy = nil
  }

  func canAllowHiddenBackSwipeContext() -> Bool {
    guard
      let nav = navigationController,
      nav.viewControllers.count >= 2,
      nav.transitionCoordinator == nil
    else {
      return false
    }
    return views.allObjects.contains { view in
      guard view.allowWhenBackHidden, view.window != nil, let owner = view.ownerViewController else {
        return false
      }
      return owner.navigationItem.hidesBackButton && Self.isPoppableLeaf(owner, in: nav)
    }
  }

  /// Fallback receive check when the wrapped delegate relies on UIKit's private
  /// `_gestureRecognizer:shouldReceiveEvent:` rather than the public receive methods.
  func shouldReceiveForProxiedGesture() -> Bool {
    if views.allObjects.isEmpty {
      uninstallProxies()
    }
    guard
      let nav = navigationController,
      nav.viewControllers.count >= 2,
      nav.transitionCoordinator == nil
    else {
      return false
    }
    if canAllowHiddenBackSwipeContext() {
      return true
    }
    // Preserve normal swipe-back if another screen without hidden back button is pushed above
    // an opted-in screen, while still respecting hidesBackButton on screens that did not opt in.
    guard let leaf = topLeafViewController(in: nav) else { return false }
    return !leaf.navigationItem.hidesBackButton
  }

  private func topLeafViewController(in nav: UINavigationController) -> UIViewController? {
    var current = nav.topViewController
    while let nestedNav = current as? UINavigationController, let top = nestedNav.topViewController {
      current = top
    }
    return current
  }
}

private final class T3BackSwipeGestureProxy: NSObject, UIGestureRecognizerDelegate {
  private weak var bridge: T3BackSwipeBridge?
  weak var originalDelegate: (any UIGestureRecognizerDelegate)?

  init(bridge: T3BackSwipeBridge, originalDelegate: (any UIGestureRecognizerDelegate)?) {
    self.bridge = bridge
    self.originalDelegate = originalDelegate
    super.init()
  }

  private static func isPrivateReceiveSelector(_ selector: Selector) -> Bool {
    let name = NSStringFromSelector(selector)
    return name.hasPrefix("_") && name.contains("Receive")
  }

  func gestureRecognizer(_ gestureRecognizer: UIGestureRecognizer, shouldReceive touch: UITouch) -> Bool {
    if let originalResult = originalDelegate?.gestureRecognizer?(gestureRecognizer, shouldReceive: touch) {
      if originalResult {
        return true
      }
      return MainActor.assumeIsolated {
        bridge?.canAllowHiddenBackSwipeContext() ?? false
      }
    }
    return MainActor.assumeIsolated {
      bridge?.shouldReceiveForProxiedGesture() ?? false
    }
  }

  func gestureRecognizer(_ gestureRecognizer: UIGestureRecognizer, shouldReceive event: UIEvent) -> Bool {
    if let originalResult = originalDelegate?.gestureRecognizer?(gestureRecognizer, shouldReceive: event) {
      if originalResult {
        return true
      }
      return MainActor.assumeIsolated {
        bridge?.canAllowHiddenBackSwipeContext() ?? false
      }
    }
    return MainActor.assumeIsolated {
      bridge?.shouldReceiveForProxiedGesture() ?? false
    }
  }

  override func responds(to aSelector: Selector!) -> Bool {
    if let sel = aSelector, Self.isPrivateReceiveSelector(sel) {
      return false
    }
    if super.responds(to: aSelector) { return true }
    return originalDelegate?.responds(to: aSelector) ?? false
  }

  override func forwardingTarget(for aSelector: Selector!) -> Any? {
    if let sel = aSelector, Self.isPrivateReceiveSelector(sel) {
      return nil
    }
    if let originalDelegate, originalDelegate.responds(to: aSelector) {
      return originalDelegate
    }
    return super.forwardingTarget(for: aSelector)
  }
}
