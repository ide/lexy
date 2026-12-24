import Device
import Foundation
@testable import LocalLexyHost
import Security
import UIKit
import XCTest

import struct ExactModules.CallContext

/// The renewal of a session. Lexus takes each refresh token once, so losing the next one signs the person out.
@MainActor
final class RenewalTests: XCTestCase {
    private let module = LexyHostModule(context: ExactModuleContext())
    private let context = CallContext(sessionId: 1, generation: 1, owner: 1, requestId: 1, origin: .app, userActivation: false, foreground: true)
    private let session = #"{"accessToken": "access-1", "refreshToken": "refresh-1", "expiresAt": 1800000000000, "first": {"sub": "user-1"}}"#
    private let renewed = Lexus.Answer(body: [Data(#"{"access_token": "access-2", "refresh_token": "refresh-2"}"#.utf8)])

    override func setUp() async throws {
        Lexus.reset()
        Clock.reset()
        Device.keychain = Keychain(["lexy.lexus": session])
        StageApplication.tasks = [:]
        StageApplication.opened = []
    }

    override func tearDown() async throws {
        Device.keychain = Keychain()
    }

    private func ask(_ turn: TurnSnapshot, _ operation: String, _ payload: [String: Any]) async throws -> HostReply {
        let payload = try JSONSerialization.data(withJSONObject: payload)
        return try await module.request(context: context, args: .init(token: turn.token, operation: operation, payload: String(decoding: payload, as: UTF8.self)))
    }

    private func renew(_ turn: TurnSnapshot, item: String = "lexy.lexus") async throws -> HostReply {
        try await ask(turn, "lexy.renew", [
            "url": "https://login.lexusdriverslogin.com/access_token", "method": "POST", "headers": [], "body": "refresh_token=refresh-1", "timeout": 60_000, "item": item,
        ])
    }

    private func kept(_ item: String = "lexy.lexus") throws -> NSDictionary {
        try JSONSerialization.jsonObject(with: XCTUnwrap(Device.keychain.items[item]).value) as! NSDictionary
    }

    private func end(_ turn: TurnSnapshot) async throws {
        _ = try await module.endTurn(context: context, args: .init(token: turn.token, session: ""))
    }

    func testTheNewRefreshTokenIsKeptBeforeTheScriptHearsOfIt() async throws {
        let turn = try await module.beginTurn(context: context, args: .init()), renewed = renewed
        Lexus.answer = { _ in
            XCTAssertEqual(StageApplication.tasks.count, 1, "iOS can suspend the app before the reply is in")
            return renewed
        }
        let reply = try await renew(turn)
        XCTAssertTrue(reply.ok && reply.body.contains("access-2"))
        // The script checks the rest before it keeps it
        XCTAssertEqual(try kept(), ["accessToken": "access-1", "refreshToken": "refresh-2", "expiresAt": 1_800_000_000_000, "first": ["sub": "user-1"]])
        XCTAssertTrue(StageApplication.tasks.isEmpty)
        try await end(turn)
    }

    func testAnyOtherReplyLeavesTheSessionAsItIs() async throws {
        let turn = try await module.beginTurn(context: context, args: .init()), before = try kept()
        for (status, body) in [
            (400, #"{"error": "invalid_grant", "refresh_token": "refresh-2"}"#), (200, #"{"access_token": "access-2"}"#), (200, #"{"refresh_token": ""}"#), (200, #"{"refresh_token": 5}"#), (200, "<html>"),
        ] {
            Lexus.answer = { _ in Lexus.Answer(status: status, body: [Data(body.utf8)]) }
            let reply = try await renew(turn)
            XCTAssertTrue(reply.ok, body)
            XCTAssertEqual(try kept(), before, body)
        }
        Lexus.answer = { _ in Lexus.Answer(failure: .networkConnectionLost) }
        let lost = try await renew(turn)
        XCTAssertFalse(lost.ok)
        // There is no session to renew after a sign-out, and the script says what the Keychain refuses
        Lexus.answer = { [renewed] _ in renewed }
        for item in ["lexy.demo.session", "other"] {
            let reply = try await renew(turn, item: item)
            XCTAssertTrue(reply.ok)
        }
        Device.keychain.failure = errSecInteractionNotAllowed
        let refused = try await renew(turn)
        XCTAssertTrue(refused.ok && refused.body.contains("refresh-2"))
        Device.keychain.failure = nil
        XCTAssertEqual(try kept(), before)
        XCTAssertEqual(Array(Device.keychain.items.keys), ["lexy.lexus"])
        XCTAssertTrue(StageApplication.tasks.isEmpty)
        try await end(turn)
    }

    /// Exact drops the script of a read that another one replaces, as a pull to refresh does
    func testARenewalOutlivesTheReadThatAskedForIt() async throws {
        let turn = try await module.beginTurn(context: context, args: .init()), renewed = renewed
        let answer = DispatchSemaphore(value: 0)
        Lexus.answer = { _ in
            answer.wait()
            return renewed
        }
        let read = Task { try await renew(turn) }
        while Lexus.requests.isEmpty { await Task.yield() }
        read.cancel()
        let next = Task { try await module.beginTurn(context: context, args: .init()) }
        while TurnGate.shared.waitingCount == 0 { await Task.yield() }
        XCTAssertEqual(StageApplication.tasks.count, 1)
        answer.signal()
        let after = try await next.value
        XCTAssertTrue(try XCTUnwrap(after.secrets.first?.value).contains("refresh-2"), "the next source would send a spent token")
        _ = try await read.value
        XCTAssertTrue(StageApplication.tasks.isEmpty)
        try await end(after)
    }

    /// Lexus can take as long as a request may, and so can the person who is asked whether to open another app
    func testNothingElseThatASourceLeavesHoldsUpTheNext() async throws {
        let answer = DispatchSemaphore(value: 0)
        Lexus.answer = { _ in
            answer.wait()
            return Lexus.Answer()
        }
        StageApplication.isSlow = true
        defer { StageApplication.isSlow = false }
        for (operation, payload) in [
            ("lexy.http", ["url": "https://onecdn.telematicsct.com/status", "method": "GET", "headers": [], "timeout": 1000]), ("lexy.native", ["op": "open", "url": "maps://"]),
        ] as [(String, [String: Any])] {
            let turn = try await module.beginTurn(context: context, args: .init())
            var isOver = false
            let left = Task {
                defer { isOver = true }
                return try await ask(turn, operation, payload)
            }
            while Lexus.requests.isEmpty || (operation == "lexy.native" && StageApplication.opened.isEmpty) { await Task.yield() }
            left.cancel()
            let next = try await module.beginTurn(context: context, args: .init())
            XCTAssertFalse(isOver, "the next source waited for \(operation)")
            try await end(next)
        }
        answer.signal()
        StageApplication.finishOpening()
    }

    /// Otherwise the write of a source that Exact dropped could land after the next source has renewed the session
    func testTheNextSourceWaitsForWhatTheLastOneHasWritten() async throws {
        let turn = try await module.beginTurn(context: context, args: .init())
        let started = DispatchSemaphore(value: 0), landing = DispatchSemaphore(value: 0)
        Device.keychain.beforeUpdate = {
            started.signal()
            landing.wait()
        }
        let write = Task { try await ask(turn, "secret.set", ["name": "lexy.lexus", "value": "written"]) }
        await Task.detached { started.waitHere() }.value
        write.cancel()
        let next = Task { try await module.beginTurn(context: context, args: .init()) }
        while TurnGate.shared.waitingCount == 0 { await Task.yield() }
        landing.signal()
        let after = try await next.value
        XCTAssertEqual(after.secrets.first?.value, "written")
        _ = try await write.value
        try await end(after)
    }
}

private extension DispatchSemaphore {
    func waitHere() { wait() }
}
