// Frees the board from a React Native popup left on screen after it closed.
//
// React Native's legacy architecture shows each <Modal> as a view controller
// presented over the board, and dismisses it in a separate, later step when JS
// closes or unmounts the popup. When that dismissal is lost, the controller
// stays on top: empty (the popup was unmounted, its content went with it) or
// with content JS has already faded out (the project switcher, the attach
// sheet). Either way the board keeps updating underneath while the controller
// takes every touch, so nothing taps and nothing scrolls (Ateam Go, 2026-12-09:
// only quitting the app got out).
//
// Such a popup is closed when the app becomes active again, which is when the
// freeze was found, and by the first touch on it at any other time. A passive
// recognizer on the app's window sees each touch before anything handles it.
// Touches that keep landing on one view over the board, as they do when
// something invisible takes them all, are reported once, naming that view, so a
// freeze with another cause can be found from the next one.
//
// Ceiling: this knows the legacy architecture's popup classes only
// (RCTModalHostView, RCTModalHostViewController). Every Expo SDK after 54 runs
// the new architecture, whose popups are other classes: there the guard closes
// nothing and only reports. Check whether it is still needed when moving.
import ExpoModulesCore
import os
import UIKit
import UIKit.UIGestureRecognizerSubclass

public final class TouchGuardModule: Module {
  private static let log = Logger(subsystem: "com.clawnify.ateam", category: "touch-guard")
  /// Touches in a row on one view over the board before they are reported.
  private static let streakLength = 5
  /// A longer pause between two touches ends a streak.
  private static let streakGap: TimeInterval = 2
  /// React Native dismisses a closed popup on the next turn of the main queue;
  /// one still up this long after is stuck.
  private static let settle: TimeInterval = 0.4

  private var started = false
  private weak var lastHit: UIView?
  private var lastTouch = Date.distantPast
  private var streak = 0

  public func definition() -> ModuleDefinition {
    Name("ExpoTouchGuard")

    Events("onReport")

    /// Watches the app's windows. Safe to call again.
    Function("start") {
      DispatchQueue.main.async { [weak self] in self?.attach() }
    }

    OnAppBecomesActive {
      DispatchQueue.main.async { [weak self] in self?.sweep() }
    }

    #if DEBUG
    /// Test hook: leaves an empty React Native popup controller over the board,
    /// the state a lost dismissal leaves behind.
    Function("leaveEmptyPopup") {
      DispatchQueue.main.async { Self.leaveEmptyPopup() }
    }
    #endif
  }

  private func attach() {
    started = true
    for window in Self.appWindows() {
      if window.gestureRecognizers?.contains(where: { $0 is TouchGuardRecognizer }) == true { continue }
      let recognizer = TouchGuardRecognizer()
      recognizer.onTouch = { [weak self] view, window in self?.inspect(view, in: window) }
      window.addGestureRecognizer(recognizer)
    }
  }

  /// Closes the popups React Native has closed that are still over a window.
  private func sweep() {
    guard started else { return }
    for window in Self.appWindows() {
      var next = window.rootViewController?.presentedViewController
      while let controller = next {
        next = controller.presentedViewController
        if Self.isPopup(controller), Self.closed(controller) {
          free(controller, in: window, found: "on return to the app")
        }
      }
    }
  }

  private func inspect(_ hit: UIView, in window: UIWindow) {
    if let popup = Self.popup(containing: hit), Self.closed(popup) {
      streak = 0
      free(popup, in: window, found: "on a touch")
      return
    }

    // A touch on the board is the app working: repeated keys and swipes land on
    // one view there all the time.
    if let board = window.rootViewController?.view, hit.isDescendant(of: board) {
      streak = 0
      return
    }
    let now = Date()
    streak = hit === lastHit && now.timeIntervalSince(lastTouch) <= Self.streakGap ? streak + 1 : 1
    lastHit = hit
    lastTouch = now
    if streak == Self.streakLength {
      report(
        "touch guard: \(streak) touches in a row on one view, \(Self.ancestry(of: hit)) (presented: \(Self.presented(in: window)))"
      )
    }
  }

  /// Dismisses a popup React Native has closed, once its own dismissal has had
  /// time to run, and tells the JS <Modal> it went.
  private func free(_ popup: UIViewController, in window: UIWindow, found: String) {
    DispatchQueue.main.asyncAfter(deadline: .now() + Self.settle) { [weak self] in
      guard let self, let presenter = popup.presentingViewController, Self.closed(popup) else { return }
      let host = Self.host(of: popup)
      let state = host == nil ? "empty" : "faded content"
      let presented = Self.presented(in: window)
      presenter.dismiss(animated: false) {
        // What React Native's own dismissal would have told the JS <Modal>.
        if let id = host.flatMap({ Self.read("identifier", of: $0) }) as? NSNumber {
          self.modalDismissed(id)
        }
      }
      self.report("touch guard: closed a popup React Native had closed, \(found) (\(state); presented: \(presented))")
    }
  }

  private func report(_ message: String) {
    Self.log.notice("\(message, privacy: .public)")
    sendEvent("onReport", ["message": message])
  }

  private func modalDismissed(_ id: NSNumber) {
    let selector = NSSelectorFromString("modalDismissed:")
    guard let type = NSClassFromString("RCTModalManager"),
      let manager = appContext?.reactBridge?.module(for: type) as? NSObject,
      manager.responds(to: selector)
    else { return }
    manager.perform(selector, with: id)
  }

  /// The app's windows, without the keyboard's.
  static func appWindows() -> [UIWindow] {
    UIApplication.shared.connectedScenes
      .compactMap { $0 as? UIWindowScene }
      .flatMap(\.windows)
      .filter { window in
        let name = String(describing: type(of: window))
        return window.rootViewController != nil && !name.contains("Keyboard") && !name.contains("TextEffects")
      }
  }

  static func isPopup(_ controller: UIViewController) -> Bool {
    String(describing: type(of: controller)) == "RCTModalHostViewController"
  }

  /// The React Native popup controller holding the touched view.
  static func popup(containing view: UIView) -> UIViewController? {
    var responder: UIResponder? = view
    while let current = responder {
      if let controller = current as? UIViewController {
        return isPopup(controller) ? controller : nil
      }
      responder = current.next
    }
    return nil
  }

  /// Still presented, with no transition running, though React Native has closed
  /// it: its content is gone, or its <Modal> is no longer `visible`.
  static func closed(_ popup: UIViewController) -> Bool {
    guard popup.presentingViewController != nil, popup.presentedViewController == nil,
      !popup.isBeingPresented, !popup.isBeingDismissed
    else { return false }
    guard let host = host(of: popup) else { return popup.view.subviews.isEmpty }
    return (read("visible", of: host) as? Bool) == false
  }

  /// The <Modal>'s host view (RCTModalHostView), through its content view.
  static func host(of popup: UIViewController) -> NSObject? {
    guard let content = popup.view.subviews.first,
      let host = read("reactSuperview", of: content) as? NSObject,
      String(describing: type(of: host)) == "RCTModalHostView"
    else { return nil }
    return host
  }

  /// A React Native property, or nil where this React Native lacks it.
  static func read(_ key: String, of object: NSObject) -> Any? {
    object.responds(to: NSSelectorFromString(key)) ? object.value(forKey: key) : nil
  }

  /// The view controllers presented over the window's root, innermost last.
  static func presented(in window: UIWindow) -> String {
    var names: [String] = []
    var next = window.rootViewController?.presentedViewController
    while let controller = next {
      var name = String(describing: type(of: controller))
      if controller.isViewLoaded { name += "[\(controller.view.subviews.count) views]" }
      if controller.isBeingPresented { name += " presenting" }
      if controller.isBeingDismissed { name += " dismissing" }
      names.append(name)
      next = controller.presentedViewController
    }
    return names.isEmpty ? "none" : names.joined(separator: " > ")
  }

  /// The touched view and its superviews toward the window.
  static func ancestry(of view: UIView) -> String {
    var names: [String] = []
    var next: UIView? = view
    while let current = next, names.count < 8 {
      names.append(String(describing: type(of: current)))
      next = current.superview
    }
    return names.joined(separator: " < ")
  }

  #if DEBUG
  static func leaveEmptyPopup() {
    guard
      let type = NSClassFromString("RCTModalHostViewController") as? UIViewController.Type,
      var top = UIApplication.shared.connectedScenes
        .compactMap({ ($0 as? UIWindowScene)?.windows.first { $0.isKeyWindow } })
        .first?.rootViewController
    else { return }
    while let above = top.presentedViewController { top = above }
    let popup = type.init()
    // As RCTModalHostView sets it before presenting; a debug build reports a popup without it.
    popup.setValue(UIInterfaceOrientationMask.all.rawValue, forKey: "supportedInterfaceOrientations")
    popup.modalPresentationStyle = .overFullScreen
    top.present(popup, animated: false)
  }
  #endif
}

/// Sees the first finger of each touch, then steps aside: it never recognizes,
/// cancels, delays or blocks a touch, so every view and gesture gets it as before.
final class TouchGuardRecognizer: UIGestureRecognizer, UIGestureRecognizerDelegate {
  var onTouch: ((UIView, UIWindow) -> Void)?

  init() {
    super.init(target: nil, action: nil)
    cancelsTouchesInView = false
    delaysTouchesBegan = false
    delaysTouchesEnded = false
    delegate = self
  }

  override func touchesBegan(_ touches: Set<UITouch>, with event: UIEvent) {
    if let touch = touches.first, let view = touch.view, let window = touch.window {
      onTouch?(view, window)
    }
    state = .failed
  }

  override func canPrevent(_ preventedGestureRecognizer: UIGestureRecognizer) -> Bool { false }

  override func canBePrevented(by preventingGestureRecognizer: UIGestureRecognizer) -> Bool { false }

  func gestureRecognizer(
    _ gestureRecognizer: UIGestureRecognizer,
    shouldRecognizeSimultaneouslyWith otherGestureRecognizer: UIGestureRecognizer
  ) -> Bool { true }
}
