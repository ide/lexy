import ExactAppModules
import Foundation

import struct ExactModules.CallContext

/// Answers host.ts: the turn that each source takes, and the requests it makes during it
final class LexyHostModule: ExactModule {
    func beginTurn(context: CallContext, args: LocalLexyHost_BeginTurnArgs) async throws -> TurnSnapshot {
        let turn = try await TurnGate.shared.acquire()
        let secrets = try await TurnGate.shared.request(turn.token) {
            try await Self.offMain { LexySecrets.readAll() }
        }
        try Task.checkCancellation()
        return TurnSnapshot(token: turn.token, session: turn.session, secrets: secrets)
    }

    func request(context: CallContext, args: LocalLexyHost_RequestArgs) async throws -> HostReply {
        // Leave behind only what the next source need not wait for, which can take as long as Lexus does
        let keepsTurn = !["lexy.http", "lexy.native"].contains(args.operation)
        return try await TurnGate.shared.request(args.token, keepsTurn: keepsTurn) {
            do {
                return HostReply(ok: true, body: try await Self.answer(args.operation, args.payload), error: "")
            } catch let error as CancellationError {
                throw error
            } catch {
                return HostReply(ok: false, body: "", error: error.localizedDescription)
            }
        }
    }

    func endTurn(context: CallContext, args: LocalLexyHost_EndTurnArgs) async throws -> Bool {
        TurnGate.shared.finish(args.token, session: args.session)
        return true
    }

    private static func answer(_ operation: String, _ payload: String) async throws -> String {
        let data = Data(payload.utf8)
        let reply = switch operation {
        case "lexy.native": try await LexyNative.answer(payload)
        case "lexy.http": try await offMain { try LexyHTTP.send(data) }
        case "lexy.renew": try await BackgroundTime.hold("Renew Lexy session") { try await offMain { try LexyRenewal.send(data) } }
        case "secret.set", "secret.forget": try await offMain { try LexySecrets.request(operation, data) }
        default: try await offMain { try LexyStorage.request(operation, data) }
        }
        return String(decoding: reply, as: UTF8.self)
    }

    private static let worker = DispatchQueue(label: "app.ide.lexy.host", qos: .userInitiated, attributes: .concurrent)

    // Block a thread of the queue's own, since Swift has few for its tasks and a request can take a minute
    private static func offMain<T: Sendable>(_ work: @escaping @Sendable () throws -> T) async throws -> T {
        try await withCheckedThrowingContinuation { continuation in
            worker.async { continuation.resume(with: Result(catching: work)) }
        }
    }
}
