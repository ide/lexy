import Foundation
import UIKit

enum LexyServices {
    static func request(_ operation: String, _ payload: Data) throws -> Data {
        if operation == "lexy.http" { return try LexyHTTP.send(payload) }
        guard operation == "lexy.native" else { return try LexyStorage.request(operation, payload) }
        guard !Thread.isMainThread else {
            throw failure("The main thread cannot wait for UIKit. Run this source on the carrier queue.")
        }
        guard let request = try JSONSerialization.jsonObject(with: payload) as? [String: Any],
              let op = request["op"] as? String else {
            throw failure("Missing native operation. Supply an op in the request.")
        }
        if op == "wait", let ms = request["ms"] as? Double, (0...3000).contains(ms) {
            Thread.sleep(forTimeInterval: ms / 1000)
            return Data("{}".utf8)
        }
        if op == "end-refresh", let id = request["id"] as? String {
            DispatchQueue.main.async { RefreshTask.finish(id) }
            return Data("{}".utf8)
        }
        let result = NativeResult()
        let reply = ExactReply { result.complete($0) }
        let deadline = DispatchTime.now() + .milliseconds(1500)
        DispatchQueue.main.async {
            guard DispatchTime.now() < deadline else { return }
            if op == "begin-refresh", let id = request["id"] as? String {
                RefreshTask.begin(id)
                reply.send([:])
                return
            }
            let module = LexyModule(context: ExactModuleContext())
            if op == "performance-clock" || op == "haptic" || op == "copy" {
                do { reply.send(try module.call(request)) }
                catch { reply.fail(error.localizedDescription) }
            } else {
                module.later(request, reply: reply)
            }
        }
        guard let answer = try result.wait(until: deadline) else {
            throw failure("The device did not answer in time. Try the request again.")
        }
        return try JSONSerialization.data(withJSONObject: answer)
    }

    private static func failure(_ message: String) -> NSError {
        NSError(domain: "LexyServices", code: 1, userInfo: [NSLocalizedDescriptionKey: message])
    }
}

// The carrier owns the wait. A late callback only releases its own result.
private final class NativeResult: @unchecked Sendable {
    private let ready = DispatchSemaphore(value: 0)
    private var value: Result<[String: Any], Error>?

    func complete(_ result: Result<[String: Any], Error>) {
        value = result
        ready.signal()
    }

    func wait(until deadline: DispatchTime) throws -> [String: Any]? {
        guard ready.wait(timeout: deadline) == .success else { return nil }
        return try value?.get()
    }
}

// Keep the app eligible to run until the rotated token reaches Keychain or iOS expires the task
@MainActor
private enum RefreshTask {
    private static var active: [String: UIBackgroundTaskIdentifier] = [:]

    static func begin(_ id: String) {
        let task = UIApplication.shared.beginBackgroundTask(withName: "Renew Lexy session") {
            finish(id)
        }
        guard task != .invalid else { return }
        active[id] = task
        // Release even if the carrier is torn down during the request
        DispatchQueue.main.asyncAfter(deadline: .now() + 120) { finish(id) }
    }

    static func finish(_ id: String) {
        if let task = active.removeValue(forKey: id) {
            UIApplication.shared.endBackgroundTask(task)
        }
    }
}
