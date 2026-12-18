import ExpoModulesCore
import UIKit

/// Buffers a cold-start iOS Home Screen Quick Action until JS subscribes.
/// Under UISceneDelegate, ExpoAppSceneDelegate forwards `connectionOptions.shortcutItem`
/// through `application(_:performActionFor:completionHandler:)` before JS starts observing
/// ExpoQuickActions' NotificationCenter event, and `didFinishLaunchingWithOptions` never
/// carries `.shortcutItem`.
final class T3QuickActionLaunchStore: @unchecked Sendable {
  static let shared = T3QuickActionLaunchStore()

  private let lock = NSLock()
  private var jsListening = false
  private var pendingShortcutItem: UIApplicationShortcutItem?

  func recordIfBeforeListener(_ item: UIApplicationShortcutItem) {
    lock.withLock {
      if !jsListening {
        pendingShortcutItem = item
      }
    }
  }

  func consumePending() -> [String: Any]? {
    let item = lock.withLock { () -> UIApplicationShortcutItem? in
      jsListening = true
      let current = pendingShortcutItem
      pendingShortcutItem = nil
      return current
    }
    guard let item else { return nil }
    var action: [String: Any] = [
      "id": item.type,
      "title": item.localizedTitle,
    ]
    if let subtitle = item.localizedSubtitle {
      action["subtitle"] = subtitle
    }
    if let userInfo = item.userInfo {
      var params: [String: Any] = [:]
      for (key, value) in userInfo {
        if let stringValue = value as? String {
          params[key] = stringValue
        } else if let numberValue = value as? NSNumber {
          params[key] = numberValue
        }
      }
      if !params.isEmpty {
        action["params"] = params
      }
    }
    return action
  }
}

public final class T3QuickActionLaunchSubscriber: ExpoAppDelegateSubscriber {
  public func application(
    _ application: UIApplication,
    didFinishLaunchingWithOptions launchOptions: [UIApplication.LaunchOptionsKey: Any]? = nil
  ) -> Bool {
    if let item = launchOptions?[.shortcutItem] as? UIApplicationShortcutItem {
      T3QuickActionLaunchStore.shared.recordIfBeforeListener(item)
    }
    return true
  }

  public func application(
    _ application: UIApplication,
    performActionFor shortcutItem: UIApplicationShortcutItem,
    completionHandler: @escaping (Bool) -> Void
  ) {
    T3QuickActionLaunchStore.shared.recordIfBeforeListener(shortcutItem)
    completionHandler(true)
  }
}
