import Device
import Foundation
@testable import LocalLexyHost
import XCTest

import struct ExactModules.CallContext

/// The turns of the app's sources: one at a time, given up by a source that is canceled or falls silent, and each with what
/// the last one kept
final class TurnTests: XCTestCase {
    func testOneSourceRunsAtATime() async throws {
        let gate = TurnGate(), inside = Counter()
        try await withThrowingTaskGroup(of: Void.self) { group in
            for _ in 0..<200 {
                group.addTask {
                    let turn = try await gate.acquire()
                    XCTAssertEqual(inside.add(1), 1, "two sources held a turn")
                    await gate.request(turn.token) { await Task.yield() }
                    inside.add(-1)
                    gate.finish(turn.token, session: "")
                }
            }
            try await group.waitForAll()
        }
    }

    func testATurnBeginsWithWhatTheLastOneKept() async throws {
        let gate = TurnGate()
        for (kept, next) in [("a", "a"), (String(repeating: "x", count: 64 * 1024 + 1), "a"), (String(repeating: "x", count: 64 * 1024), "x"), ("b", "b")] {
            let turn = try await gate.acquire()
            gate.finish(turn.token, session: kept)
            // A turn has only one end
            gate.finish(turn.token, session: "late")
            let after = try await gate.acquire()
            XCTAssertEqual(after.session.prefix(1), next.prefix(1))
            gate.finish(after.token, session: after.session)
        }
    }

    func testSourcesTakeTheirTurnsInOrderWithoutTheCanceledOnes() async throws {
        let gate = TurnGate(), first = try await gate.acquire()
        let second = await waiting(gate), canceled = await waiting(gate), third = await waiting(gate)
        canceled.cancel()
        await expectCanceled(canceled)
        gate.finish(first.token, session: "first")
        let next = try await second.value
        XCTAssertEqual(next.session, "first")
        gate.finish(next.token, session: "second")
        let turn = try await third.value
        XCTAssertEqual(turn.session, "second")
        // One that is canceled before it gets in line
        await expectCanceled(Task {
            withUnsafeCurrentTask { $0?.cancel() }
            return try await gate.acquire()
        })
        gate.finish(turn.token, session: "")
        gate.finish(try await gate.acquire().token, session: "")
    }

    func testACanceledSourceGivesUpItsTurnDuringARequest() async throws {
        let gate = TurnGate(), first = try await gate.acquire()
        let started = AsyncStream<Void>.makeStream(), finished = AsyncStream<Void>.makeStream()
        let source = Task {
            await gate.request(first.token) {
                started.continuation.finish()
                // As a request to Lexus does, this goes on after the source is canceled
                await Task.detached { for await _ in finished.stream {} }.value
            }
            gate.finish(first.token, session: "late")
        }
        for await _ in started.stream {}
        let next = Task { try await gate.acquire() }
        source.cancel()
        let turn = try await next.value
        finished.continuation.finish()
        await source.value
        // The request that it left does not count as one of the next source's
        await gate.request(turn.token) {}
        let last = await waiting(gate)
        gate.finish(turn.token, session: "kept")
        let after = try await last.value
        XCTAssertEqual(after.session, "kept", "a source that lost its turn wrote the session")
        await gate.request(after.token) {}
        _ = await waiting(gate)
        Clock.advance(10)
        XCTAssertEqual(gate.waitingCount, 0)
    }

    func testACanceledSourceKeepsItsTurnUntilItsWritesLand() async throws {
        // The write can land before Exact gets to cancel it as well
        for isCanceled in [true, false] {
            let gate = TurnGate(), first = try await gate.acquire()
            let write = await held(gate, first, keepsTurn: true), read = await held(gate, first)
            read.task.cancel()
            if isCanceled { write.task.cancel() }
            let next = await waiting(gate)
            Clock.advance(60)
            XCTAssertEqual(gate.waitingCount, 1, "the next source began before the last one's write was in")
            write.end()
            // The read goes on, and nothing waits for it
            let turn = try await next.value
            read.end()
            await read.task.value
            // The next source can write and be canceled in turn
            await gate.request(turn.token, keepsTurn: true) {}
            let after = await held(gate, turn)
            after.task.cancel()
            gate.finish(try await gate.acquire().token, session: "")
            after.end()
        }
    }

    /// A source answers without waiting for what it logs
    func testAWriteThatOutlivesItsTurnHoldsUpNoOther() async throws {
        let gate = TurnGate(), first = try await gate.acquire()
        let write = await held(gate, first, keepsTurn: true)
        gate.finish(first.token, session: "")
        let turn = try await gate.acquire(), read = await held(gate, turn)
        read.task.cancel()
        gate.finish(try await gate.acquire().token, session: "")
        write.end()
        read.end()
    }

    func testASourceThatIsCanceledAsItGetsItsTurnGivesItUp() async throws {
        let gate = TurnGate(), first = try await gate.acquire(), executor = HeldExecutor()
        let source = Task(executorPreference: executor) { _ = try await gate.acquire() }
        while gate.waitingCount == 0 { executor.run() }
        let next = await waiting(gate)
        gate.finish(first.token, session: "")
        // It has the turn and has not heard of it yet
        source.cancel()
        let turn = try await next.value
        gate.finish(turn.token, session: "")
        executor.run()
    }

    func testASourceThatIsSilentForTenSecondsLosesItsTurn() async throws {
        Clock.reset()
        let gate = TurnGate(), silent = try await gate.acquire(), next = await waiting(gate)
        Clock.advance(9.9)
        XCTAssertEqual(gate.waitingCount, 1)
        Clock.advance(0.1)
        let busy = try await next.value, last = await waiting(gate)
        gate.finish(silent.token, session: "late")
        // A request may take longer, and the ten seconds begin after it
        Clock.advance(5)
        await gate.request(busy.token) { Clock.advance(60) }
        await gate.request(busy.token) {}
        Clock.advance(5)
        await gate.request(busy.token) {}
        Clock.advance(9.9)
        XCTAssertEqual(gate.waitingCount, 1, "a busy source lost its turn")
        Clock.advance(0.1)
        let turn = try await last.value
        XCTAssertEqual(turn.session, "")
        gate.finish(turn.token, session: "")
    }

    /// The next source can run at once, on the thread that gives it the turn, and use the gate there
    func testTheGateIsOpenAsASourceGetsItsTurn() async throws {
        let gate = TurnGate(), first = try await gate.acquire()
        Task(executorPreference: HereExecutor()) {
            let turn = try await gate.acquire()
            gate.finish(turn.token, session: "")
        }
        while gate.waitingCount == 0 { await Task.yield() }
        let isDone = expectation(description: "the gate is not locked")
        Thread.detachNewThread {
            gate.finish(first.token, session: "")
            isDone.fulfill()
        }
        await fulfillment(of: [isDone], timeout: 5)
    }

    // MARK: - The module that Exact calls

    @MainActor
    func testATurnReadsTheKeychainAndAnswersEachRequest() async throws {
        Device.keychain = Keychain(["lexy.lexus": "session"])
        defer { Device.keychain = Keychain() }
        let module = LexyHostModule(context: ExactModuleContext())
        let context = CallContext(sessionId: 1, generation: 1, owner: 1, requestId: 1, origin: .app, userActivation: false, foreground: true)
        let turn = try await module.beginTurn(context: context, args: .init())
        XCTAssertEqual(turn.secrets.map(\.name), ["lexy.lexus", "lexy.demo", "lexy.demo.session", "lexy.session", "lexy.maps"])
        XCTAssertEqual(turn.secrets.map(\.value), ["session", nil, nil, nil, nil])
        XCTAssertEqual(turn.secrets.compactMap(\.error), [])

        let ask = { (operation: String, payload: String) in
            try await module.request(context: context, args: .init(token: turn.token, operation: operation, payload: payload))
        }
        let written = try await ask("secret.set", #"{"name": "lexy.demo", "value": "1"}"#)
        XCTAssertEqual(written, HostReply(ok: true, body: "", error: ""))
        XCTAssertEqual(Device.keychain.items["lexy.demo"].map { String(decoding: $0.value, as: UTF8.self) }, "1")
        let waited = try await ask("lexy.native", #"{"op": "wait", "ms": 0}"#)
        XCTAssertEqual(waited.body, "{}")
        // What fails says why, and the source goes on
        for (operation, payload) in [("lexy.http", #"{"url": "https://example.com", "method": "GET", "headers": [], "timeout": 1000}"#), ("lexy.native", #"{"op": "unknown"}"#), ("unknown", "{}")] {
            let refused = try await ask(operation, payload)
            XCTAssertTrue(!refused.ok && !refused.error.isEmpty && refused.body.isEmpty, operation)
        }
        // Exact drops the reply of a source that it canceled
        let canceled = Task { try await module.request(context: context, args: .init(token: turn.token, operation: "lexy.native", payload: #"{"op": "wait", "ms": 3000}"#)) }
        canceled.cancel()
        do {
            _ = try await canceled.value
            XCTFail("a canceled request answered")
        } catch {
            XCTAssertTrue(error is CancellationError)
        }
        for session in ["", "kept"] {
            let next = try await module.beginTurn(context: context, args: .init())
            XCTAssertEqual(next.session, session)
            let ended = try await module.endTurn(context: context, args: .init(token: next.token, session: "kept"))
            XCTAssertTrue(ended)
        }
    }

    // MARK: -

    /// A request under way in a source's turn, until `end`
    private func held(_ gate: TurnGate, _ turn: TurnGate.Turn, keepsTurn: Bool = false) async -> (task: Task<Void, Never>, end: () -> Void) {
        let started = AsyncStream<Void>.makeStream(), ended = AsyncStream<Void>.makeStream()
        let task = Task {
            await gate.request(turn.token, keepsTurn: keepsTurn) {
                started.continuation.finish()
                // As what the host does, this goes on after the source is canceled
                await Task.detached { for await _ in ended.stream {} }.value
            }
        }
        for await _ in started.stream {}
        return (task, { ended.continuation.finish() })
    }

    /// A source that has taken its place in line
    private func waiting(_ gate: TurnGate) async -> Task<TurnGate.Turn, Error> {
        let before = gate.waitingCount
        let task = Task { try await gate.acquire() }
        while gate.waitingCount == before { await Task.yield() }
        return task
    }

    private func expectCanceled(_ task: Task<TurnGate.Turn, Error>) async {
        do {
            _ = try await task.value
            XCTFail("a canceled source took a turn")
        } catch {
            XCTAssertTrue(error is CancellationError)
        }
    }
}

extension TurnGate {
    /// How many sources are in line
    var waitingCount: Int {
        let mirror = Mirror(reflecting: self)
        return (mirror.descendant("lock") as! NSLock).withLock { (mirror.descendant("waiting") as! [Any]).count }
    }
}

/// Runs a task on the thread that resumes it, inside the call that does
private final class HereExecutor: TaskExecutor {
    func enqueue(_ job: consuming ExecutorJob) {
        job.runSynchronously(on: asUnownedTaskExecutor())
    }
}

/// Keeps a task from running but in `run`
private final class HeldExecutor: TaskExecutor, @unchecked Sendable {
    private let lock = NSLock()
    private var jobs: [UnownedJob] = []

    func enqueue(_ job: consuming ExecutorJob) {
        let job = UnownedJob(job)
        lock.withLock { jobs.append(job) }
    }

    func run() {
        let ready = lock.withLock {
            defer { jobs = [] }
            return jobs
        }
        ready.forEach { $0.runSynchronously(on: asUnownedTaskExecutor()) }
    }
}

private final class Counter: @unchecked Sendable {
    private let lock = NSLock()
    private var count = 0

    @discardableResult
    func add(_ by: Int) -> Int {
        lock.withLock {
            count += by
            return count
        }
    }
}
