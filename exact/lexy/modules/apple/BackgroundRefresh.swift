import ExactBackgroundAdapter
import LocalLexyHost
import UIKit

/// Has iOS run the app's `refresh` background task (app.json), which reads the vehicle, while there is a session with Lexus
enum LexyBackgroundRefresh {
    private static let taskId = "refresh"

    @MainActor
    static func syncSchedule() {
        guard let app = UIApplication.shared.delegate as? AppDelegate,
              let coordinator = exactBackgroundHost(for: app)?.coordinator else { return }
        // Reading the Keychain can block
        DispatchQueue.global(qos: .utility).async {
            guard hasLexusSession() else {
                _ = try? coordinator.unregisterSync(taskId: taskId)
                return
            }
            try? coordinator.registerSync(ExactBackgroundSyncRequest(
                taskId: taskId,
                accountId: "lexy",
                // The least time between two runs. iOS picks each run's time, often hours later.
                minIntervalMs: 2 * 3600 * 1000,
                constraints: ExactBackgroundConstraints(network: .connected)
            ))
        }
    }
}
