import Device
import ExactBackgroundAdapter
import MapKit
import UIKit
import XCTest

/// The app's other native views, and its life cycle
@MainActor
final class ViewTests: XCTestCase {
    private lazy var stage = Stage()

    private func make(_ tag: String, _ props: [String: String] = [:], message: @escaping (String) -> Void = { _ in }) throws -> ExactNativeInstance {
        let events = ExactNativeEvents(emit: { action, value in
            XCTAssertEqual(action, .message)
            message(value)
        }, onIntrinsicSize: { _ in })
        return try LexyModule.views[tag]!.create(module: LexyModule(context: ExactModuleContext()), props: props, events: events)
    }

    // MARK: - The life cycle

    private func post(_ name: Notification.Name) {
        NotificationCenter.default.post(name: name, object: nil)
    }

    func testThePageSaysWhenTheAppIsHiddenAndWhenTheClockIsSet() throws {
        XCTAssertTrue(LexyModule.views["lexy-page"]!.firstFrame, "a launch in the background has only its first frame")
        var messages: [String] = []
        StageApplication.state = .background
        let hidden = try make("lexy-page") { messages.append($0) }
        XCTAssertEqual(messages, ["hidden"])
        hidden.destroy()
        StageApplication.state = .active
        messages = []
        let page = try make("lexy-page") { messages.append($0) }
        post(UIApplication.didEnterBackgroundNotification)
        post(UIApplication.willEnterForegroundNotification)
        post(UIApplication.significantTimeChangeNotification)
        XCTAssertEqual(messages, ["hidden", "visible", "clock"])
        // The Mac's own network, whichever way it is
        turn { messages.count > 3 }
        XCTAssertTrue(["online", "offline"].contains(messages[3]))
        page.destroy()
        messages = []
        post(UIApplication.didEnterBackgroundNotification)
        XCTAssertEqual(messages, [])
    }

    func testOnlyALexusSessionIsRefreshedInTheBackground() throws {
        let coordinator = StageApplication.appDelegate.host.coordinator
        let changed = DispatchSemaphore(value: 0)
        nonisolated(unsafe) var schedule: ExactBackgroundSyncRequest?
        coordinator.onChange = {
            schedule = $0
            changed.signal()
        }
        defer { coordinator.onChange = nil }
        let page = try make("lexy-page")
        changed.wait()
        XCTAssertNil(schedule, "no one is signed in")
        for (event, items, isScheduled) in [
            (UIApplication.didEnterBackgroundNotification, ["lexy.lexus": "{}"], true),
            (UIApplication.willEnterForegroundNotification, ["lexy.lexus": "{}", "lexy.demo": "1"], false),
            (UIApplication.didEnterBackgroundNotification, ["lexy.lexus": ""], false),
        ] {
            Device.keychain = Keychain(items)
            post(event)
            changed.wait()
            XCTAssertEqual(schedule != nil, isScheduled, "\(items)")
            if let schedule {
                XCTAssertEqual([schedule.taskId, schedule.accountId], ["refresh", "lexy"])
                XCTAssertEqual(schedule.minIntervalMs, 2 * 60 * 60 * 1000)
                XCTAssertEqual(schedule.constraints.network, .connected)
            }
        }
        page.destroy()
        Device.keychain = Keychain()
    }

    // MARK: - The mark

    func testTheMarkFollowsTheAppearance() throws {
        let mark = try make("lexy-mark").view
        mark.frame = CGRect(x: 0, y: 0, width: 120, height: 120)
        stage.root.view.addSubview(mark)
        let draw = { (style: UIUserInterfaceStyle) -> [UInt8] in
            mark.layer.displayIfNeeded()
            mark.overrideUserInterfaceStyle = style
            mark.updateTraitsIfNeeded()
            XCTAssertTrue(mark.layer.needsDisplay(), "it keeps the colors of the last appearance")
            var pixels = [UInt8](repeating: 0, count: 120 * 120 * 4)
            let context = CGContext(data: &pixels, width: 120, height: 120, bitsPerComponent: 8, bytesPerRow: 480,
                                    space: CGColorSpaceCreateDeviceRGB(), bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue)!
            // UIKit draws from the top down
            context.translateBy(x: 0, y: 120)
            context.scaleBy(x: 1, y: -1)
            UIGraphicsPushContext(context)
            mark.draw(mark.bounds)
            UIGraphicsPopContext()
            return pixels
        }
        let dark = draw(.dark), light = draw(.light)
        XCTAssertGreaterThan(light.filter { $0 > 0 }.count, 1000)
        XCTAssertTrue(light != dark)
        XCTAssertEqual(light.prefix(4), [0, 0, 0, 0], "it has a background")
        for pixels in [light, dark] {
            // In the middle of the arc at the upper right
            let red = (32 * 120 + 110) * 4
            XCTAssertTrue(pixels[red] > 200 && pixels[red + 2] < 100, "\(pixels[red..<red + 4])")
        }
    }

    // MARK: - The map

    private let parked = ["latitude": "37.33", "longitude": "-122.01", "marker-title": "My Lexus", "interactive": "true"]

    func testTheMapShowsTheStreetsAroundTheCarOnceItHasASize() throws {
        let instance = try make("lexy-map", parked), map = try XCTUnwrap(instance.view as? MKMapView)
        XCTAssertEqual(instance.containerAutoresizingMask, .flexibleHeight)
        XCTAssertTrue(map.isScrollEnabled && map.isZoomEnabled && map.isRotateEnabled && map.isPitchEnabled)
        XCTAssertEqual(map.annotations.map(\.title), ["My Lexus"])
        map.layoutIfNeeded()
        map.frame = CGRect(x: 0, y: 0, width: 300, height: 300)
        map.layoutIfNeeded()
        XCTAssertEqual(map.centerCoordinate.latitude, 37.33, accuracy: 0.001)
        XCTAssertEqual(map.camera.centerCoordinateDistance, 976.5625, accuracy: 10)
        // A person can move it, and the car has not moved
        map.setCenter(CLLocationCoordinate2D(latitude: 37.4, longitude: -122.1), animated: false)
        try instance.setProps(parked.merging(["marker-title": "Road Trip"]) { $1 })
        map.layoutIfNeeded()
        XCTAssertEqual(map.centerCoordinate.latitude, 37.4, accuracy: 0.001)
        XCTAssertEqual(map.annotations.map(\.title), ["Road Trip"])
        try instance.setProps(parked.merging(["latitude": "38"]) { $1 })
        map.layoutIfNeeded()
        XCTAssertEqual(map.centerCoordinate.latitude, 38, accuracy: 0.001)
        map.setCenter(CLLocationCoordinate2D(latitude: 37.4, longitude: -122.1), animated: false)
        try instance.setProps(parked.merging(["latitude": "38"]) { $1 })
        map.layoutIfNeeded()
        XCTAssertEqual(map.centerCoordinate.latitude, 37.4, accuracy: 0.001)
        let pin = map.delegate?.mapView?(map, viewFor: map.annotations[0]) as? MKMarkerAnnotationView
        XCTAssertEqual(pin?.displayPriority, .required)
        let empty = try XCTUnwrap(make("lexy-map", [:]).view as? MKMapView)
        empty.frame = CGRect(x: 0, y: 0, width: 300, height: 300)
        empty.layoutIfNeeded()
        XCTAssertEqual(empty.centerCoordinate.latitude, 0, accuracy: 0.001)
        XCTAssertEqual(empty.centerCoordinate.longitude, 0, accuracy: 0.001)
    }

    func testTheDashboardsPictureWaitsUntilItIsWhole() throws {
        let map = try XCTUnwrap(make("lexy-map", parked.merging(["interactive": "false"]) { $1 }).view as? MKMapView)
        XCTAssertEqual(map.layer.cornerRadius, 18)
        XCTAssertTrue(map.clipsToBounds)
        XCTAssertFalse(map.isScrollEnabled || map.isZoomEnabled || map.isRotateEnabled || map.isPitchEnabled)
        XCTAssertTrue(map.isUserInteractionEnabled, "the Legal link cannot open")
        XCTAssertTrue(map.annotations.isEmpty)
        let rendered = { map.delegate!.mapViewDidFinishRenderingMap!(map, fullyRendered: $0) }
        rendered(true)
        XCTAssertEqual(map.alpha, 0, "it shows before it has a size")
        map.frame = CGRect(x: 0, y: 0, width: 300, height: 300)
        rendered(false)
        XCTAssertEqual(map.alpha, 0)
        rendered(true)
        XCTAssertEqual(map.alpha, 0.3744, accuracy: 0.001)
        map.alpha = 0.5
        rendered(true)
        XCTAssertEqual(map.alpha, 0.5, accuracy: 0.001, "a second render faded the picture in again")
    }

    /// Without a network, MapKit never says that the picture is whole
    func testThePictureShowsWhatItHasInTheEnd() throws {
        let stage = Stage(), map = try XCTUnwrap(make("lexy-map", parked.merging(["interactive": "false"]) { $1 }).view as? MKMapView)
        stage.advance(2.4)
        XCTAssertEqual(map.alpha, 0)
        stage.advance(0.1)
        XCTAssertGreaterThan(map.alpha, 0)
    }
}
