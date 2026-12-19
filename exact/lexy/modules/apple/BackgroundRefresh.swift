// Periodic iOS background refresh scheduled through Exact's app-owned ExactBackgroundCoordinator
// (declared in app.json `background_tasks`, registered pre-scene by Exact's AppDelegate hook).
import ExactBackgroundAdapter
import Foundation
import Security
import UIKit

enum LexyBackgroundRefresh {
    private static let taskId = "refresh"
    // Minimum interval between iOS background refresh runs. iOS treats earliestBeginDate as
    // a lower bound and runs opportunistically (typically every 2–6 hours while idle/charging).
    private static let minIntervalMs: Int64 = 2 * 3600 * 1000

    @MainActor
    static func syncSchedule() {
        guard let app = UIApplication.shared.delegate as? AppDelegate,
              let coordinator = exactBackgroundHost(for: app)?.coordinator
        else { return }
        let signedIn = hasRealSession()
        DispatchQueue.global(qos: .utility).async {
            if signedIn {
                try? coordinator.registerSync(
                    ExactBackgroundSyncRequest(
                        taskId: taskId,
                        accountId: "lexy",
                        minIntervalMs: minIntervalMs,
                        constraints: ExactBackgroundConstraints(network: .connected)
                    )
                )
            } else {
                _ = try? coordinator.unregisterSync(taskId: taskId)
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
}
