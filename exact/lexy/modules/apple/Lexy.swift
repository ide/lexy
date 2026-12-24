import Network
import UIKit

/// The app's native views, and its hatches, which `Presentation` carries out
final class LexyModule: ExactModule, ExactHatchProvider {
    private lazy var presentation = Presentation()

    override class var views: [String: ExactNativeFactory] {
        [
            "lexy-page": ExactNativeFactory(for: LexyModule.self, firstFrame: true) { _, _, events in PageEvents(events: events) },
            "lexy-list": ExactNativeFactory(for: LexyModule.self) { _, props, events in SettingsList(props: props, events: events) },
            "lexy-map": ExactNativeFactory(for: LexyModule.self) { _, props, events in VehicleMap(props: props, events: events) },
            "lexy-mark": ExactNativeFactory(for: LexyModule.self) { _, _, events in LexyMark(events: events) },
        ]
    }

    func updateHatch(_ name: String, view: UIView, data: [String: String]) {
        presentation.update(name, view, data)
    }

    func frameHatch(_ name: String, view: UIView, previous: CGRect) {
        presentation.frame(name, view, previous)
    }

    func endHatch(_ name: String, view: UIView) {
        presentation.end(name, view)
    }
}

let exactModule: ExactModule.Type = LexyModule.self

/// Tells Contract when iOS suspends or resumes the app, when the clock is set, and whether there is a network. Exact's own
/// page facts keep the values that they start with.
private final class PageEvents: ExactNativeInstance {
    private let anchor = UIView()
    private let monitor = NWPathMonitor()
    override var view: ExactNativeView { anchor }

    override init(events: ExactNativeEvents) {
        super.init(events: events)
        let center = NotificationCenter.default
        center.addObserver(self, selector: #selector(hidden), name: UIApplication.didEnterBackgroundNotification, object: nil)
        center.addObserver(self, selector: #selector(visible), name: UIApplication.willEnterForegroundNotification, object: nil)
        center.addObserver(self, selector: #selector(clockChanged), name: UIApplication.significantTimeChangeNotification, object: nil)
        // Contract starts as visible, which the app is not when iOS launches it for a background refresh
        if UIApplication.shared.applicationState == .background {
            events.message("hidden")
        }
        LexyBackgroundRefresh.syncSchedule()
        monitor.pathUpdateHandler = { [weak self] path in
            MainActor.assumeIsolated {
                self?.events.message(path.status == .unsatisfied ? "offline" : "online")
            }
        }
        monitor.start(queue: .main)
    }

    @objc private func hidden() {
        LexyBackgroundRefresh.syncSchedule()
        events.message("hidden")
    }

    @objc private func visible() {
        LexyBackgroundRefresh.syncSchedule()
        events.message("visible")
    }

    @objc private func clockChanged() {
        events.message("clock")
    }

    override func destroy() {
        NotificationCenter.default.removeObserver(self)
        monitor.cancel()
    }
}
