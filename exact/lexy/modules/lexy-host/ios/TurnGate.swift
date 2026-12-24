import Foundation

/// Runs Lexy's sources one at a time, as each starts from what the last one kept, and two that renewed the session at once
/// would spend the same refresh token.
///
/// A source holds its turn from `acquire` to `finish`. It loses the turn early when its task is canceled, because Exact
/// then drops the script without another call, and when the script asks for nothing for a while.
final class TurnGate: @unchecked Sendable {
    typealias Turn = (token: String, session: String)
    /// Resumes a source that waited. Call it after unlocking: the system may hold a task's own locks while it runs the
    /// cancellation handler, which takes this lock, and resuming the task takes those.
    /// https://developer.apple.com/documentation/swift/withtaskcancellationhandler(operation:oncancel:isolation:)
    private typealias Resumption = () -> Void

    static let shared = TurnGate()

    private static let idleLimit: TimeInterval = 10
    private let lock = NSLock()
    private let timers = DispatchQueue(label: "app.ide.lexy.turns")
    private var waiting: [(token: String, continuation: CheckedContinuation<Turn, Error>)] = []
    private var holder: String?
    private var activeRequests = 0
    private var idleTimer: DispatchWorkItem?
    private var session = ""

    func acquire() async throws -> Turn {
        let token = UUID().uuidString
        return try await withTaskCancellationHandler {
            try await withCheckedThrowingContinuation { continuation in
                change {
                    // The handler below had nothing to cancel if it ran before this
                    if Task.isCancelled {
                        return { continuation.resume(throwing: CancellationError()) }
                    }
                    waiting.append((token, continuation))
                    return holder == nil ? admitNext() : nil
                }
            }
        } onCancel: {
            change {
                guard let index = waiting.firstIndex(where: { $0.token == token }) else {
                    return release(token)
                }
                let waiter = waiting.remove(at: index)
                return { waiter.continuation.resume(throwing: CancellationError()) }
            }
        }
    }

    /// Runs one request of the source that holds the turn
    func request<T: Sendable>(_ token: String, _ work: @Sendable () async throws -> T) async rethrows -> T {
        change {
            if holder == token {
                activeRequests += 1
                idleTimer?.cancel()
            }
            return nil
        }
        defer {
            change {
                guard holder == token else { return nil }
                if Task.isCancelled {
                    return release(token)
                }
                activeRequests -= 1
                if activeRequests == 0 {
                    releaseWhenIdle(token)
                }
                return nil
            }
        }
        return try await withTaskCancellationHandler(operation: work) {
            change { release(token) }
        }
    }

    /// Ends the turn, and keeps `session` for the next one
    func finish(_ token: String, session: String) {
        change {
            if holder == token, session.utf8.count <= 64 * 1024 {
                self.session = session
            }
            return release(token)
        }
    }

    private func change(_ update: () -> Resumption?) {
        lock.withLock(update)?()
    }

    private func release(_ token: String) -> Resumption? {
        guard holder == token else { return nil }
        idleTimer?.cancel()
        holder = nil
        activeRequests = 0
        return admitNext()
    }

    private func admitNext() -> Resumption? {
        guard !waiting.isEmpty else { return nil }
        let (token, continuation) = waiting.removeFirst()
        let turn = (token, session)
        holder = token
        releaseWhenIdle(token)
        return { continuation.resume(returning: turn) }
    }

    private func releaseWhenIdle(_ token: String) {
        let timer = DispatchWorkItem { [self] in
            change { activeRequests == 0 ? release(token) : nil }
        }
        idleTimer = timer
        timers.asyncAfter(deadline: .now() + Self.idleLimit, execute: timer)
    }
}
