// Goes into each module under test, where these shadow Dispatch's own functions: time passes only when a test says
import Device
import Dispatch

extension DispatchTime {
    static func now() -> DispatchTime { Clock.now }
}

extension DispatchQueue {
    func asyncAfter(deadline: DispatchTime, execute work: @escaping @Sendable () -> Void) {
        Clock.wait(until: deadline, work)
    }

    func asyncAfter(deadline: DispatchTime, execute work: DispatchWorkItem) {
        nonisolated(unsafe) let work = work
        Clock.wait(until: deadline) { work.perform() }
    }
}

extension DispatchSemaphore {
    func wait(timeout: DispatchTime) -> DispatchTimeoutResult {
        nonisolated(unsafe) var isLate = false
        Clock.wait(until: timeout) { [self] in
            isLate = true
            signal()
        }
        wait()
        return isLate ? .timedOut : .success
    }
}
