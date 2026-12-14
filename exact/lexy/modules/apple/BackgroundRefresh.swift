// Periodic iOS background refresh (BGAppRefreshTask) that fetches Lexus's server-cached
// telemetry into SQLite without waking the vehicle.
import BackgroundTasks
import Foundation
import Security
import UIKit

enum LexyBackgroundRefresh {
    static let didSyncNotification = Notification.Name("LexyBackgroundRefreshDidSync")

    // Minimum interval between iOS background refresh runs. iOS treats earliestBeginDate as
    // a lower bound and runs opportunistically (typically every 2–6 hours while idle/charging).
    private static let minimumInterval: TimeInterval = 2 * 3600
    private static let emptyArgs = Data([6, 0, 0, 0, 0]) // canonical exact_plan::Value::List([])

    private static let stateLock = NSLock()
    private static var registered = false

    static var taskIdentifier: String {
        "\(Bundle.main.bundleIdentifier ?? "app.ide.lexy").refresh"
    }

    @MainActor
    static func register() {
        let shouldRegister = stateLock.withLock { () -> Bool in
            if registered { return false }
            registered = true
            return true
        }
        guard shouldRegister else { return }
        BGTaskScheduler.shared.register(forTaskWithIdentifier: taskIdentifier, using: nil) { task in
            guard let refresh = task as? BGAppRefreshTask else {
                task.setTaskCompleted(success: false)
                return
            }
            handle(refresh)
        }
        schedule()
    }

    static func schedule() {
        guard hasRealSession() else {
            BGTaskScheduler.shared.cancel(taskRequestWithIdentifier: taskIdentifier)
            return
        }
        let request = BGAppRefreshTaskRequest(identifier: taskIdentifier)
        request.earliestBeginDate = Date(timeIntervalSinceNow: minimumInterval)
        try? BGTaskScheduler.shared.submit(request)
    }

    private static func handle(_ task: BGAppRefreshTask) {
        schedule()
        let completionLock = NSLock()
        var completed = false
        let finish: @Sendable (Bool) -> Void = { success in
            let first = completionLock.withLock { () -> Bool in
                if completed { return false }
                completed = true
                return true
            }
            if first {
                task.setTaskCompleted(success: success)
            }
        }
        task.expirationHandler = {
            finish(false)
        }
        IbexCarrierHost.callBundledSource("backgroundRefresh", args: emptyArgs) { result in
            switch result {
            case .success(let data):
                let ok = decodeDoneOk(data)
                if ok {
                    NotificationCenter.default.post(name: didSyncNotification, object: nil)
                }
                finish(ok)
            case .failure:
                finish(false)
            }
        }
    }

    private static func hasRealSession() -> Bool {
        guard let bundle = Bundle.main.bundleIdentifier else { return false }
        if readSecret(bundle: bundle, account: "lexy.demo") == "1" {
            return false
        }
        guard let session = readSecret(bundle: bundle, account: "lexy.lexus") else {
            return false
        }
        return !session.isEmpty
    }

    private static func readSecret(bundle: String, account: String) -> String? {
        let query: [CFString: Any] = [
            kSecClass: kSecClassGenericPassword,
            kSecAttrService: bundle,
            kSecAttrAccount: account,
            kSecUseDataProtectionKeychain: true,
            kSecReturnData: true,
            kSecMatchLimit: kSecMatchLimitOne,
        ]
        var result: CFTypeRef?
        guard SecItemCopyMatching(query as CFDictionary, &result) == errSecSuccess,
              let data = result as? Data
        else { return nil }
        return String(data: data, encoding: .utf8)
    }

    // Decode the single Bool field (`ok`) from a canonical exact_plan::Value::Record (`shape Done`),
    // regardless of field ordering.
    private static func decodeDoneOk(_ data: Data) -> Bool {
        let bytes = [UInt8](data)
        var offset = 0
        func readU32() -> Int? {
            guard offset + 4 <= bytes.count else { return nil }
            let value =
                Int(bytes[offset])
                | (Int(bytes[offset + 1]) << 8)
                | (Int(bytes[offset + 2]) << 16)
                | (Int(bytes[offset + 3]) << 24)
            offset += 4
            return value
        }
        guard offset < bytes.count, bytes[offset] == 7 else { return false }
        offset += 1
        guard let count = readU32() else { return false }
        for _ in 0..<count {
            guard offset < bytes.count else { return false }
            let tag = bytes[offset]
            offset += 1
            switch tag {
            case 0: // Number (f64)
                guard offset + 8 <= bytes.count else { return false }
                offset += 8
            case 1: // Bool (`ok`)
                guard offset < bytes.count else { return false }
                return bytes[offset] != 0
            case 2: // String (u32 len + UTF-8 bytes)
                guard let len = readU32(), len >= 0, offset + len <= bytes.count else { return false }
                offset += len
            case 3, 4: // Unit / None
                break
            default:
                return false
            }
        }
        return false
    }
}
