import CoreLocation
import UIKit

/// The device's services that Lexy uses, each by the `op` of its request
@MainActor
enum LexyNative {
    private static let pages: Set = ["apps.apple.com", "ctlexusapp.com", "expo.dev"]
    private static let mapsSchemes: Set = ["maps", "comgooglemaps", "waze"]
    private static let mapsPages: Set = ["maps.apple.com", "www.google.com", "waze.com"]

    static func answer(_ payload: String) async throws -> String {
        let request = try JSONSerialization.jsonObject(with: Data(payload.utf8)) as? [String: Any]
        let reply = try JSONSerialization.data(withJSONObject: try await run(request ?? [:]))
        return String(decoding: reply, as: UTF8.self)
    }

    private static func run(_ request: [String: Any]) async throws -> [String: Any] {
        func field<T>(_ name: String) throws -> T {
            guard let value = request[name] as? T else {
                throw failure("The native request has no usable \(name). Check the call in the app’s TypeScript.")
            }
            return value
        }
        let op: String = try field("op")
        switch op {
        case "wait":
            let ms: Double = try field("ms")
            guard (0...3000).contains(ms) else {
                throw failure("Invalid wait duration. Supply milliseconds between 0 and 3000.")
            }
            try await Task.sleep(nanoseconds: UInt64(ms * 1_000_000))
        case "begin-refresh":
            RefreshTask.begin(try field("id"))
        case "end-refresh":
            RefreshTask.finish(try field("id"))
        case "observe":
            return RouteClock.shared.report(limit: try field("limit"))
        case "copy":
            let text: String = try field("text")
            UIPasteboard.general.string = text
        case "haptic":
            play(try field("style"))
        case "link", "open":
            let address: String = try field("url")
            guard let url = URL(string: address), op == "link" ? isPage(url, on: pages) : isMaps(url) else {
                throw failure("Unsupported link. Use an address that Lexy’s native module allows.")
            }
            return ["opened": await UIApplication.shared.open(url)]
        case "installed":
            let has = { (scheme: String) in URL(string: "\(scheme)://").map(UIApplication.shared.canOpenURL) ?? false }
            return ["apple": has("maps"), "google": has("comgooglemaps"), "waze": has("waze")]
        case "device":
            return device()
        case "geocode":
            return ["line": try await street(latitude: try field("latitude"), longitude: try field("longitude"))]
        default:
            throw failure("Unknown Lexy native operation: \(op).")
        }
        return [:]
    }

    private static func play(_ style: String) {
        switch style {
        case "selection": UISelectionFeedbackGenerator().selectionChanged()
        case "impact-light": UIImpactFeedbackGenerator(style: .light).impactOccurred()
        case "success": UINotificationFeedbackGenerator().notificationOccurred(.success)
        case "error": UINotificationFeedbackGenerator().notificationOccurred(.error)
        default: UIImpactFeedbackGenerator(style: .medium).impactOccurred()
        }
    }

    private static func isMaps(_ url: URL) -> Bool {
        mapsSchemes.contains(url.scheme ?? "") || isPage(url, on: mapsPages)
    }

    private static func isPage(_ url: URL, on hosts: Set<String>) -> Bool {
        url.scheme == "https" && url.user == nil && url.password == nil && url.port == nil && hosts.contains(url.host ?? "")
    }

    private static func device() -> [String: Any] {
        var system = utsname()
        uname(&system)
        let hardware = withUnsafeBytes(of: &system.machine) { String(decoding: $0.prefix { $0 != 0 }, as: UTF8.self) }
        return [
            // True for an iPhone app on a Mac as well
            "model": ProcessInfo.processInfo.isMacCatalystApp ? "Mac" : UIDevice.current.model,
            "osVersion": "\(UIDevice.current.systemName) \(UIDevice.current.systemVersion)",
            "hardwareId": hardware,
            "locale": Locale.current.identifier,
            "timezone": TimeZone.current.identifier,
        ]
    }

    /// The nearest street address, without repeating a number that the street's name already starts with, or the place's
    /// name where there is no street
    private static func street(latitude: Double, longitude: Double) async throws -> String {
        let place = try await CLGeocoder().reverseGeocodeLocation(CLLocation(latitude: latitude, longitude: longitude)).first
        let number = place?.subThoroughfare?.trimmingCharacters(in: .whitespaces) ?? ""
        let street = place?.thoroughfare?.trimmingCharacters(in: .whitespaces) ?? ""
        if street.isEmpty {
            return place?.name?.trimmingCharacters(in: .whitespaces) ?? ""
        }
        return number.isEmpty || street == number || street.hasPrefix(number + " ") ? street : "\(number) \(street)"
    }

    private static func failure(_ message: String) -> NSError {
        NSError(domain: "LexyHost", code: 1, userInfo: [NSLocalizedDescriptionKey: message])
    }
}

/// Keeps the app running in the background until a renewed session is in the Keychain, or iOS ends the task first
@MainActor
private enum RefreshTask {
    private static var active: [String: UIBackgroundTaskIdentifier] = [:]

    static func begin(_ id: String) {
        let task = UIApplication.shared.beginBackgroundTask(withName: "Renew Lexy session") { finish(id) }
        guard task != .invalid else { return }
        active[id] = task
        // Exact can drop the script during the request, and then nothing else ends the task
        Task {
            try? await Task.sleep(nanoseconds: 120 * 1_000_000_000)
            finish(id)
        }
    }

    static func finish(_ id: String) {
        if let task = active.removeValue(forKey: id) {
            UIApplication.shared.endBackgroundTask(task)
        }
    }
}
