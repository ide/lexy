import UIKit

/// Measure the first display link callback after a route arrives. The callback
/// does not establish when the screen was presented or became interactive.
@MainActor
public final class RouteClock: NSObject {
    public static let shared = RouteClock()
    private let session = UUID().uuidString
    private let key = "lexy.routeSamples"
    private let writer = DispatchQueue(label: "app.ide.lexy.samples")
    private lazy var rows: [[String: Any]] = {
        guard let data = UserDefaults.standard.data(forKey: key),
              let saved = try? PropertyListSerialization.propertyList(from: data, format: nil) else { return [] }
        return saved as? [[String: Any]] ?? []
    }()
    private var first = true
    private var pending: (route: String, start: Double)?
    private var link: CADisplayLink?

    public func screenChanged(_ route: String) {
        // A route replaced before the callback never had a tick of its own
        pending = (route, CACurrentMediaTime())
        if link == nil {
            let next = CADisplayLink(target: self, selector: #selector(tick))
            link = next
            next.add(to: .main, forMode: .common)
        }
    }

    @objc private func tick() {
        let end = CACurrentMediaTime()
        let now = Date().timeIntervalSince1970
        link?.invalidate()
        link = nil
        guard let sample = pending else { return }
        pending = nil
        let startup = first
        first = false
        let value: Double
        if startup {
            guard let start = processStart(), start <= now else { return }
            value = now - start
        } else {
            value = end - sample.start
        }
        let row: [String: Any] = [
            "time": now, "session": session, "route": sample.route,
            "category": startup ? "appStartup" : "navigation",
            "name": "TICK", "value": value
        ]
        rows = [row] + recent().prefix(199)
        if let data = try? PropertyListSerialization.data(fromPropertyList: rows, format: .binary, options: 0) {
            writer.async { [key] in UserDefaults.standard.set(data, forKey: key) }
        }
    }

    func report(limit: Int) -> [String: Any] {
        ["session": session, "metrics": Array(recent().prefix(max(0, limit)))]
    }

    private func recent() -> [[String: Any]] {
        let cutoff = Date().timeIntervalSince1970 - 7 * 86400
        return rows.filter { ($0["time"] as? Double ?? 0) > cutoff }
    }

    private func processStart() -> Double? {
        var info = kinfo_proc()
        var size = MemoryLayout<kinfo_proc>.stride
        var mib: [Int32] = [CTL_KERN, KERN_PROC, KERN_PROC_PID, getpid()]
        guard sysctl(&mib, 4, &info, &size, nil, 0) == 0 else { return nil }
        let start = info.kp_proc.p_starttime
        guard start.tv_sec > 0 else { return nil }
        return Double(start.tv_sec) + Double(start.tv_usec) / 1e6
    }
}
