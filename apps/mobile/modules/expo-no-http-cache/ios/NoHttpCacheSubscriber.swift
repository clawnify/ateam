// Keeps web requests off the phone's disk.
//
// iOS saves a web answer in Library/Caches/<bundle id>/Cache.db unless told not
// to, together with the request: its Authorization header and its body. For Ateam
// Go that is a provider's token, such as the Hetzner token that creates a box.
// `Cache-Control: no-store` on the request prevents it, but not in a
// debug build, where Expo's network inspector (ExpoRequestInterceptorProtocol)
// marks every answer as fine to save, and every new call would have to remember it.
//
// So the app has no HTTP cache at all. Every session made from
// URLSessionConfiguration.default, React Native's included, takes URLCache.shared
// when it is made, so this runs before React Native starts.
import ExpoModulesCore

public final class NoHttpCacheSubscriber: ExpoAppDelegateSubscriber {
  public func application(
    _ application: UIApplication,
    willFinishLaunchingWithOptions launchOptions: [UIApplication.LaunchOptionsKey: Any]? = nil
  ) -> Bool {
    URLCache.shared = URLCache(memoryCapacity: 0, diskCapacity: 0)
    Self.deleteSaved()
    return true
  }

  /// What earlier versions saved. The files go, not just their rows: SQLite leaves
  /// the bytes of a deleted row in the file.
  private static func deleteSaved() {
    guard let id = Bundle.main.bundleIdentifier,
      let caches = FileManager.default.urls(for: .cachesDirectory, in: .userDomainMask).first
    else { return }
    let folder = caches.appendingPathComponent(id)
    for name in ["Cache.db", "Cache.db-wal", "Cache.db-shm", "fsCachedData"] {
      try? FileManager.default.removeItem(at: folder.appendingPathComponent(name))
    }
  }
}
