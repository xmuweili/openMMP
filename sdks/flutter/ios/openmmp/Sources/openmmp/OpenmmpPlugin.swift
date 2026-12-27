import AdAttributionKit
import AdServices
import AppTrackingTransparency
import Flutter
import Security
import StoreKit
import UIKit

public class OpenmmpPlugin: NSObject, FlutterPlugin {
  public static func register(with registrar: FlutterPluginRegistrar) {
    let channel = FlutterMethodChannel(name: "openmmp", binaryMessenger: registrar.messenger())
    registrar.addMethodCallDelegate(OpenmmpPlugin(), channel: channel)
    if #available(iOS 16, *) {
      registrar.register(PasteButtonFactory(messenger: registrar.messenger()), withId: "openmmp/paste")
    }
  }

  public func handle(_ call: FlutterMethodCall, result: @escaping FlutterResult) {
    switch call.method {
    case "describe":
      do {
        result(try describe())
      } catch {
        result(FlutterError(code: "describe", message: error.localizedDescription, details: nil))
      }
    case "evidence":
      evidence(result)
    case "hasLink":
      guard #available(iOS 16, *) else { return result(false) }
      // Says only that there is a link. Reading it would make iOS ask the user.
      UIPasteboard.general.detectPatterns(for: [.probableWebURL]) { found in
        let hasLink = (try? found.get())?.isEmpty == false
        DispatchQueue.main.async { result(hasLink) }
      }
    case "updateAppleConversion":
      guard let arguments = call.arguments as? [String: Any], let fine = arguments["fine"] as? Int,
        let coarse = arguments["coarse"] as? String, let lock = arguments["lock"] as? Bool
      else { return result(FlutterError(code: "updateAppleConversion", message: "bad arguments", details: nil)) }
      Conversion(fine: fine, coarse: coarse, lock: lock).update { error in
        DispatchQueue.main.async {
          result(error.map { FlutterError(code: "updateAppleConversion", message: "\($0)", details: nil) })
        }
      }
    case "markInstalled":
      Mark.set()
      result(nil)
    case "clearMark":
      Mark.clear()
      result(nil)
    default:
      result(FlutterMethodNotImplemented)
    }
  }

  private func describe() throws -> [String: Any?] {
    let files = FileManager.default
    var directory = try files.url(
      for: .applicationSupportDirectory, in: .userDomainMask, appropriateFor: nil, create: true
    ).appendingPathComponent("openmmp", isDirectory: true)
    try files.createDirectory(at: directory, withIntermediateDirectories: true)
    // A backup restored on another phone must not bring this install's ID along.
    var values = URLResourceValues()
    values.isExcludedFromBackup = true
    try directory.setResourceValues(values)

    return [
      "directory": directory.path,
      "appVersion": Bundle.main.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String,
      "osVersion": UIDevice.current.systemVersion,
      "model": model(),
      "trackingStatus": trackingStatus(),
      "installedAt": installedAt().map { Int($0.timeIntervalSince1970 * 1000) },
      "isTest": isTest(),
      "wasInstalledBefore": Mark.exists(),
    ]
  }

  /// A token that tells Apple, and only Apple, which ad led here. Needs no
  /// tracking permission. Empty where there will never be one, and an error
  /// where asking again may help.
  private func evidence(_ result: @escaping FlutterResult) {
    guard #available(iOS 14.3, *) else { return result([]) }
    // The system may need a moment, so not on the main thread.
    DispatchQueue.global(qos: .utility).async {
      let answer: Any?
      do {
        answer = [["type": "apple_ads", "token": try AAAttribution.attributionToken()]]
      } catch let error as AAAttributionError where error.code == .platformNotSupported {
        answer = []
      } catch {
        answer = FlutterError(code: "evidence", message: error.localizedDescription, details: nil)
      }
      DispatchQueue.main.async { result(answer) }
    }
  }

  /// The system makes this folder when the app is installed, and updates keep it.
  private func installedAt() -> Date? {
    guard let documents = FileManager.default.urls(for: .documentDirectory, in: .userDomainMask).first else { return nil }
    return try? documents.resourceValues(forKeys: [.creationDateKey]).creationDate
  }

  private func model() -> String {
    if let simulated = ProcessInfo.processInfo.environment["SIMULATOR_MODEL_IDENTIFIER"] { return simulated }
    var system = utsname()
    uname(&system)
    return withUnsafeBytes(of: &system.machine) { bytes in
      String(decoding: bytes.prefix { $0 != 0 }, as: UTF8.self)
    }
  }

  /// Reads the answer. Never asks the question.
  private func trackingStatus() -> String {
    guard #available(iOS 14, *) else { return "unavailable" }
    switch ATTrackingManager.trackingAuthorizationStatus {
    case .authorized: return "authorized"
    case .denied: return "denied"
    case .restricted: return "restricted"
    case .notDetermined: return "not_determined"
    @unknown default: return "unavailable"
    }
  }

  private func isTest() -> Bool {
    #if targetEnvironment(simulator)
      return true
    #else
      // TestFlight and App Review use Apple's sandbox.
      return Bundle.main.appStoreReceiptURL?.lastPathComponent == "sandboxReceipt"
    #endif
  }
}

/// What Apple's anonymous ad reports say about this customer. Apple has two
/// systems for them and says to tell both. iOS ignores this when no ad led here.
/// It has failed only if neither took it: the first launch is then still unknown.
private struct Conversion {
  let fine: Int
  let coarse: String
  let lock: Bool

  func update(_ done: @escaping (Error?) -> Void) {
    guard #available(iOS 17.4, *) else { return updateSKAdNetwork(done) }
    // SKAdNetwork hands its call on to AdAttributionKit without the coarse value.
    // A lock makes iOS ignore what follows, so the complete call goes first then,
    // and last otherwise.
    if lock {
      updateAdAttributionKit { first in self.updateSKAdNetwork { done($0 == nil ? nil : first) } }
    } else {
      updateSKAdNetwork { first in self.updateAdAttributionKit { done($0 == nil ? nil : first) } }
    }
  }

  @available(iOS 17.4, *)
  private func updateAdAttributionKit(_ done: @escaping (Error?) -> Void) {
    let value: AdAttributionKit.CoarseConversionValue = coarse == "high" ? .high : coarse == "medium" ? .medium : .low
    Task {
      do {
        try await Postback.updateConversionValue(fine, coarseConversionValue: value, lockPostback: lock)
        done(nil)
      } catch {
        done(error)
      }
    }
  }

  private func updateSKAdNetwork(_ done: @escaping (Error?) -> Void) {
    if #available(iOS 16.1, *) {
      let value: SKAdNetwork.CoarseConversionValue = coarse == "high" ? .high : coarse == "medium" ? .medium : .low
      SKAdNetwork.updatePostbackConversionValue(fine, coarseValue: value, lockWindow: lock, completionHandler: done)
    } else if #available(iOS 15.4, *) {
      SKAdNetwork.updatePostbackConversionValue(fine, completionHandler: done)
    } else {
      if #available(iOS 14, *) {
        SKAdNetwork.updateConversionValue(fine)
      } else {
        SKAdNetwork.registerAppForAdNetworkAttribution() // iOS 13 has no values
      }
      done(nil)
    }
  }
}

/// A Keychain entry. It holds no identifier, only that the app was here, stays
/// when the app is deleted, and never leaves this phone.
private enum Mark {
  private static let query: [CFString: Any] = [
    kSecClass: kSecClassGenericPassword,
    kSecAttrService: "io.openmmp",
    kSecAttrAccount: "installed",
  ]

  /// Nil when the Keychain gives no answer, for example before the first unlock.
  static func exists() -> Bool? {
    switch SecItemCopyMatching(query as CFDictionary, nil) {
    case errSecSuccess: return true
    case errSecItemNotFound: return false
    default: return nil
    }
  }

  static func set() {
    var item = query
    item[kSecAttrAccessible] = kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly
    item[kSecValueData] = Data([1])
    SecItemAdd(item as CFDictionary, nil)
  }

  static func clear() {
    SecItemDelete(query as CFDictionary)
  }
}
