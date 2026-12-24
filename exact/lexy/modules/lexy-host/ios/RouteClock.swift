import UIKit

/// Times how long a launch and each change of screen take, up to the display link's next callback. That says when UIKit
/// could draw the screen, not when it was presented or answered touches.
@MainActor
public final class RouteClock: NSObject {
    public static let shared = RouteClock()

    private let session = UUID().uuidString
    private let key = "lexy.routeSamples"
    private let writer = DispatchQueue(label: "app.ide.lexy.samples")
    /// Newest first
    private lazy var samples: [[String: Any]] = {
        let saved = UserDefaults.standard.data(forKey: key).flatMap { try? PropertyListSerialization.propertyList(from: $0, format: nil) }
        return saved as? [[String: Any]] ?? []
    }()
    private var isLaunch = true
    private var pending: (route: String, start: Double)?
    private var link: CADisplayLink?

    public func screenChanged(_ route: String) {
        // Drop a route that is replaced before the callback, as nothing drew it
        pending = (route, CACurrentMediaTime())
        if link == nil {
            link = CADisplayLink(target: self, selector: #selector(tick))
            link?.add(to: .main, forMode: .common)
        }
    }

    /// The samples of the past week, as many as `limit`
    func report(limit: Int) -> [String: Any] {
        ["session": session, "metrics": Array(recent().prefix(max(0, limit)))]
    }

    @objc private func tick() {
        let end = CACurrentMediaTime(), now = Date().timeIntervalSince1970
        link?.invalidate()
        link = nil
        guard let (route, start) = pending else { return }
        pending = nil
        let category = isLaunch ? "appStartup" : "navigation"
        let seconds = isLaunch ? processStart().map { now - $0 } : end - start
        isLaunch = false
        // The clock can have been set back since the process started
        guard let seconds, seconds >= 0 else { return }
        let sample: [String: Any] = [
            "time": now, "session": session, "route": route, "category": category, "name": "TICK", "value": seconds,
        ]
        samples = [sample] + recent().prefix(199)
        if let data = try? PropertyListSerialization.data(fromPropertyList: samples, format: .binary, options: 0) {
            writer.async { [key] in UserDefaults.standard.set(data, forKey: key) }
        }
    }

    private func recent() -> [[String: Any]] {
        let cutoff = Date().timeIntervalSince1970 - 7 * 86400
        return samples.filter { ($0["time"] as? Double ?? 0) > cutoff }
    }

    private func processStart() -> Double? {
        var info = kinfo_proc()
        var size = MemoryLayout<kinfo_proc>.stride
        var name: [Int32] = [CTL_KERN, KERN_PROC, KERN_PROC_PID, getpid()]
        guard sysctl(&name, 4, &info, &size, nil, 0) == 0 else { return nil }
        let start = info.kp_proc.p_starttime
        return start.tv_sec > 0 ? Double(start.tv_sec) + Double(start.tv_usec) / 1e6 : nil
    }
}
