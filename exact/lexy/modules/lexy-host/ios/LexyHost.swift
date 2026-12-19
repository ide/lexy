import CoreLocation
import ExactAppModules
import Foundation
import Security
import UIKit

import struct ExactModules.CallContext

final class LexyHostModule: ExactModule {
    func beginTurn(context: CallContext, args: LocalLexyHost_BeginTurnArgs) async throws -> TurnSnapshot {
        let lease = try await TurnGate.shared.acquire()
        let token = lease.token
        TurnGate.shared.beginCall(token)
        let secrets: [SecretEntry] = await withTaskCancellationHandler {
            await Self.runOffMain { LexySecrets.readAll() }
        } onCancel: {
            TurnGate.shared.cancelCall(token)
        }
        if Task.isCancelled {
            TurnGate.shared.endCall(token, cancelled: true)
            throw CancellationError()
        }
        TurnGate.shared.endCall(token, cancelled: false)
        return TurnSnapshot(token: token, session: lease.session, secrets: secrets)
    }

    func request(context: CallContext, args: LocalLexyHost_RequestArgs) async throws -> HostReply {
        let token = args.token
        let operation = args.operation
        let payload = args.payload
        TurnGate.shared.beginCall(token)
        defer { TurnGate.shared.endCall(token, cancelled: Task.isCancelled) }
        return try await withTaskCancellationHandler {
            do {
                let body = try await Self.dispatch(operation: operation, payload: payload)
                return HostReply(ok: true, body: body, error: "")
            } catch is CancellationError {
                throw CancellationError()
            } catch {
                return HostReply(ok: false, body: "", error: error.localizedDescription)
            }
        } onCancel: {
            TurnGate.shared.cancelCall(token)
        }
    }

    func endTurn(context: CallContext, args: LocalLexyHost_EndTurnArgs) async throws -> Bool {
        TurnGate.shared.finish(token: args.token, session: args.session)
        return true
    }

    @MainActor
    private static func dispatch(operation: String, payload: String) async throws -> String {
        if operation == "lexy.native" {
            return try await LexyNative.handle(payload)
        }
        let data = Data(payload.utf8)
        let reply: Data = try await runOffMain {
            if operation == "lexy.http" {
                return try LexyHTTP.send(data)
            }
            if operation.hasPrefix("secret.") {
                return try LexySecrets.request(operation, data)
            }
            return try LexyStorage.request(operation, data)
        }
        return String(decoding: reply, as: UTF8.self)
    }

    private static let worker = DispatchQueue(label: "app.ide.lexy.host", qos: .userInitiated, attributes: .concurrent)

    private static func runOffMain<T: Sendable>(_ work: @escaping @Sendable () throws -> T) async throws -> T {
        try await withCheckedThrowingContinuation { continuation in
            worker.async {
                do {
                    continuation.resume(returning: try work())
                } catch {
                    continuation.resume(throwing: error)
                }
            }
        }
    }

    private static func runOffMain<T: Sendable>(_ work: @escaping @Sendable () -> T) async -> T {
        await withCheckedContinuation { continuation in
            worker.async {
                continuation.resume(returning: work())
            }
        }
    }
}

// Serialize Lexy's Ibex source turns so OAuth token rotations and transient session
// state never race across concurrent resource jobs, while releasing immediately on
// Swift task cancellation or an idle JS timeout.
private final class TurnGate: @unchecked Sendable {
    static let shared = TurnGate()

    private final class Waiter: @unchecked Sendable {
        let token = UUID().uuidString
        var cancelled = false
        var continuation: CheckedContinuation<(token: String, session: String), Error>?
    }

    private let lock = NSLock()
    private let watchdogQueue = DispatchQueue(label: "app.ide.lexy.turn-watchdog")
    private var holder: String?
    private var activeCalls = 0
    private var watchdog: DispatchWorkItem?
    private var waiters: [Waiter] = []
    private var sessionState = ""

    func acquire() async throws -> (token: String, session: String) {
        let waiter = Waiter()
        return try await withTaskCancellationHandler {
            try await withCheckedThrowingContinuation { continuation in
                let immediate: Result<(token: String, session: String), Error>? = lock.withLock {
                    if waiter.cancelled || Task.isCancelled {
                        return .failure(CancellationError())
                    }
                    if holder == nil {
                        holder = waiter.token
                        activeCalls = 0
                        armWatchdogLocked(for: waiter.token)
                        return .success((waiter.token, sessionState))
                    }
                    waiter.continuation = continuation
                    waiters.append(waiter)
                    return nil
                }
                if let immediate {
                    continuation.resume(with: immediate)
                }
            }
        } onCancel: {
            let (toCancel, next): (
                CheckedContinuation<(token: String, session: String), Error>?,
                (CheckedContinuation<(token: String, session: String), Error>, (String, String))?
            ) = lock.withLock {
                waiter.cancelled = true
                if let index = waiters.firstIndex(where: { $0 === waiter }) {
                    waiters.remove(at: index)
                    let cont = waiter.continuation
                    waiter.continuation = nil
                    return (cont, nil)
                }
                if holder == waiter.token {
                    return (nil, releaseLocked(expected: waiter.token))
                }
                return (nil, nil)
            }
            toCancel?.resume(throwing: CancellationError())
            if let (continuation, value) = next {
                continuation.resume(returning: value)
            }
        }
    }

    func beginCall(_ token: String) {
        lock.withLock {
            guard holder == token else { return }
            activeCalls += 1
            watchdog?.cancel()
            watchdog = nil
        }
    }

    func cancelCall(_ token: String) {
        let next = lock.withLock { () -> (CheckedContinuation<(token: String, session: String), Error>, (String, String))? in
            guard holder == token else { return nil }
            return releaseLocked(expected: token)
        }
        if let (continuation, value) = next {
            continuation.resume(returning: value)
        }
    }

    func endCall(_ token: String, cancelled: Bool) {
        let next = lock.withLock { () -> (CheckedContinuation<(token: String, session: String), Error>, (String, String))? in
            guard holder == token else { return nil }
            if cancelled {
                return releaseLocked(expected: token)
            }
            activeCalls = max(0, activeCalls - 1)
            if activeCalls == 0 {
                armWatchdogLocked(for: token)
            }
            return nil
        }
        if let (continuation, value) = next {
            continuation.resume(returning: value)
        }
    }

    func finish(token: String, session: String) {
        let next = lock.withLock { () -> (CheckedContinuation<(token: String, session: String), Error>, (String, String))? in
            guard holder == token else { return nil }
            if session.utf8.count <= 64 * 1024 {
                sessionState = session
            }
            return releaseLocked(expected: token)
        }
        if let (continuation, value) = next {
            continuation.resume(returning: value)
        }
    }

    private func armWatchdogLocked(for token: String) {
        watchdog?.cancel()
        let item = DispatchWorkItem { [weak self] in
            guard let self else { return }
            let next = self.lock.withLock { () -> (CheckedContinuation<(token: String, session: String), Error>, (String, String))? in
                guard self.holder == token, self.activeCalls == 0 else { return nil }
                return self.releaseLocked(expected: token)
            }
            if let (continuation, value) = next {
                continuation.resume(returning: value)
            }
        }
        watchdog = item
        watchdogQueue.asyncAfter(deadline: .now() + 10, execute: item)
    }

    private func releaseLocked(expected token: String) -> (CheckedContinuation<(token: String, session: String), Error>, (String, String))? {
        guard holder == token else { return nil }
        watchdog?.cancel()
        watchdog = nil
        activeCalls = 0
        while !waiters.isEmpty {
            let next = waiters.removeFirst()
            guard !next.cancelled, let continuation = next.continuation else { continue }
            next.continuation = nil
            holder = next.token
            armWatchdogLocked(for: next.token)
            return (continuation, (next.token, sessionState))
        }
        holder = nil
        return nil
    }
}

private enum LexySecrets {
    private static let orderedNames = [
        "lexy.lexus",
        "lexy.demo",
        "lexy.demo.session",
        "lexy.session",
        "lexy.maps",
    ]
    private static let allowedNames = Set(orderedNames)

    private struct Request: Decodable {
        let name: String
        let value: String?
    }

    static func readAll() -> [SecretEntry] {
        guard let bundle = Bundle.main.bundleIdentifier else {
            let message = failure(errSecParam).localizedDescription
            return orderedNames.map { SecretEntry(name: $0, value: nil, error: message) }
        }
        return orderedNames.map { name in
            var lookup = baseQuery(bundle: bundle, name: name)
            lookup[kSecReturnData] = true
            lookup[kSecMatchLimit] = kSecMatchLimitOne
            var result: CFTypeRef?
            let status = SecItemCopyMatching(lookup as CFDictionary, &result)
            if status == errSecItemNotFound {
                return SecretEntry(name: name, value: nil, error: nil)
            }
            guard status == errSecSuccess else {
                return SecretEntry(name: name, value: nil, error: failure(status).localizedDescription)
            }
            guard let data = result as? Data, let value = String(data: data, encoding: .utf8) else {
                return SecretEntry(name: name, value: nil, error: failure(errSecDecode).localizedDescription)
            }
            return SecretEntry(name: name, value: value, error: nil)
        }
    }

    static func request(_ operation: String, _ payload: Data) throws -> Data {
        guard let request = try? JSONDecoder().decode(Request.self, from: payload),
              allowedNames.contains(request.name),
              let bundle = Bundle.main.bundleIdentifier
        else {
            throw failure(errSecParam)
        }
        let query = baseQuery(bundle: bundle, name: request.name)
        switch operation {
        case "secret.get":
            var lookup = query
            lookup[kSecReturnData] = true
            lookup[kSecMatchLimit] = kSecMatchLimitOne
            var result: CFTypeRef?
            let status = SecItemCopyMatching(lookup as CFDictionary, &result)
            if status == errSecItemNotFound { return Data("null".utf8) }
            guard status == errSecSuccess else { throw failure(status) }
            guard let data = result as? Data, let value = String(data: data, encoding: .utf8) else {
                throw failure(errSecDecode)
            }
            return try JSONEncoder().encode(value)
        case "secret.set":
            guard let value = request.value else { throw failure(errSecParam) }
            let fields: [CFString: Any] = [
                kSecValueData: Data(value.utf8),
                kSecAttrAccessible: kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly,
            ]
            var status = SecItemUpdate(query as CFDictionary, fields as CFDictionary)
            if status == errSecItemNotFound {
                status = SecItemAdd(query.merging(fields) { _, new in new } as CFDictionary, nil)
                if status == errSecDuplicateItem {
                    status = SecItemUpdate(query as CFDictionary, fields as CFDictionary)
                }
            }
            guard status == errSecSuccess else { throw failure(status) }
            return Data()
        case "secret.forget":
            let status = SecItemDelete(query as CFDictionary)
            guard status == errSecSuccess || status == errSecItemNotFound else { throw failure(status) }
            return Data()
        default:
            throw failure(errSecParam)
        }
    }

    private static func baseQuery(bundle: String, name: String) -> [CFString: Any] {
        [
            kSecClass: kSecClassGenericPassword,
            kSecAttrService: bundle,
            kSecAttrAccount: name,
            kSecUseDataProtectionKeychain: true,
        ]
    }

    private static func failure(_ status: OSStatus) -> NSError {
        NSError(
            domain: NSOSStatusErrorDomain,
            code: Int(status),
            userInfo: [
                NSLocalizedDescriptionKey:
                    "The app couldn’t access its session in Keychain (\(status)). Unlock the device and try again. If this persists, check the app’s secret permissions."
            ]
        )
    }
}

@MainActor
private enum LexyNative {
    static func handle(_ payload: String) async throws -> String {
        guard let request = try JSONSerialization.jsonObject(with: Data(payload.utf8)) as? [String: Any],
              let op = request["op"] as? String
        else {
            throw failure("Missing native operation. Supply an op in the request.")
        }
        switch op {
        case "wait":
            guard let ms = request["ms"] as? Double, (0...3000).contains(ms) else {
                throw failure("Invalid wait duration. Supply milliseconds between 0 and 3000.")
            }
            try await Task.sleep(nanoseconds: UInt64(ms * 1_000_000))
            return "{}"
        case "begin-refresh":
            guard let id = request["id"] as? String else { throw failure("Missing refresh task id.") }
            RefreshTask.begin(id)
            return "{}"
        case "end-refresh":
            guard let id = request["id"] as? String else { throw failure("Missing refresh task id.") }
            RefreshTask.finish(id)
            return "{}"
        case "observe":
            return try encode(RouteClock.shared.report(limit: request["limit"] as? Int ?? 0))
        case "copy":
            guard let text = request["text"] as? String else { throw failure("Missing clipboard text.") }
            UIPasteboard.general.string = text
            return try encode(["ok": true])
        case "performance-clock":
            return try encode([
                "ms": ProcessInfo.processInfo.systemUptime * 1000,
                "epoch": Date().timeIntervalSince1970 * 1000,
            ])
        case "haptic":
            switch request["style"] as? String {
            case "selection": UISelectionFeedbackGenerator().selectionChanged()
            case "impact-light": UIImpactFeedbackGenerator(style: .light).impactOccurred()
            case "success": UINotificationFeedbackGenerator().notificationOccurred(.success)
            case "warning": UINotificationFeedbackGenerator().notificationOccurred(.warning)
            case "error": UINotificationFeedbackGenerator().notificationOccurred(.error)
            default: UIImpactFeedbackGenerator(style: .medium).impactOccurred()
            }
            return try encode(["ok": true])
        case "link":
            guard let text = request["url"] as? String, let url = URL(string: text),
                  url.scheme == "https", url.user == nil, url.password == nil, url.port == nil,
                  ["apps.apple.com", "ctlexusapp.com", "expo.dev", "maps.apple.com", "www.google.com", "www.waze.com"].contains(url.host ?? "")
            else {
                throw failure("Unsupported link. Use an HTTPS link to a Lexy destination.")
            }
            let opened = await UIApplication.shared.open(url)
            return try encode(["opened": opened])
        case "open":
            guard let text = request["url"] as? String, let url = URL(string: text),
                  let scheme = url.scheme,
                  ["maps", "comgooglemaps", "waze"].contains(scheme)
                    || (scheme == "https" && ["maps.apple.com", "www.google.com", "waze.com"].contains(url.host ?? ""))
            else {
                throw failure("Invalid maps URL. Choose Apple Maps, Google Maps or Waze.")
            }
            let opened = await UIApplication.shared.open(url)
            return try encode(["opened": opened])
        case "device":
            let info = ProcessInfo.processInfo
            var sys = utsname()
            uname(&sys)
            let hardwareId = withUnsafePointer(to: &sys.machine) {
                $0.withMemoryRebound(to: CChar.self, capacity: 1) { String(cString: $0) }
            }
            return try encode([
                "model": info.isiOSAppOnMac || info.isMacCatalystApp ? "Mac" : UIDevice.current.model,
                "osVersion": "\(UIDevice.current.systemName) \(UIDevice.current.systemVersion)",
                "hardwareId": hardwareId,
                "locale": Locale.current.identifier,
                "timezone": TimeZone.current.identifier,
            ])
        case "installed":
            let has = { (scheme: String) in URL(string: "\(scheme)://").map(UIApplication.shared.canOpenURL) ?? false }
            return try encode(["apple": has("maps"), "google": has("comgooglemaps"), "waze": has("waze")])
        case "geocode":
            guard let latitude = request["latitude"] as? Double, let longitude = request["longitude"] as? Double else {
                throw failure("Unknown request or missing coordinates. Send geocode with latitude and longitude.")
            }
            let placemarks = try await CLGeocoder().reverseGeocodeLocation(CLLocation(latitude: latitude, longitude: longitude))
            let place = placemarks.first
            let number = place?.subThoroughfare?.trimmingCharacters(in: .whitespaces) ?? ""
            let street = place?.thoroughfare?.trimmingCharacters(in: .whitespaces) ?? ""
            let line: String
            if !street.isEmpty {
                line = number.isEmpty || street == number || street.hasPrefix(number + " ") ? street : "\(number) \(street)"
            } else {
                line = place?.name?.trimmingCharacters(in: .whitespaces) ?? ""
            }
            return try encode(["line": line])
        default:
            throw failure("Unknown Lexy native operation: \(op).")
        }
    }

    private static func encode(_ object: [String: Any]) throws -> String {
        let data = try JSONSerialization.data(withJSONObject: object)
        return String(decoding: data, as: UTF8.self)
    }

    private static func failure(_ message: String) -> NSError {
        NSError(domain: "LexyHost", code: 1, userInfo: [NSLocalizedDescriptionKey: message])
    }
}

// Keep the app eligible to run until the rotated token reaches Keychain or iOS expires the task.
@MainActor
private enum RefreshTask {
    private static var active: [String: UIBackgroundTaskIdentifier] = [:]

    static func begin(_ id: String) {
        let task = UIApplication.shared.beginBackgroundTask(withName: "Renew Lexy session") {
            Task { @MainActor in finish(id) }
        }
        guard task != .invalid else { return }
        active[id] = task
        // Release even if the carrier is torn down during the request.
        Task { @MainActor in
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
