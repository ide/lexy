import CoreLocation
import Foundation
@testable import LocalLexyHost
import UIKit
import XCTest

/// The device's services: links, the clipboard, haptics, addresses, and the timings of screens
@MainActor
final class NativeTests: XCTestCase {
    override func setUp() async throws {
        StageApplication.schemes = []
        StageApplication.opened = []
    }

    @discardableResult
    private func ask(_ op: String, _ fields: [String: Any] = [:]) async throws -> [String: Any] {
        let payload = try JSONSerialization.data(withJSONObject: fields.merging(["op": op]) { $1 })
        let reply = try await LexyNative.answer(String(decoding: payload, as: UTF8.self))
        return try JSONSerialization.jsonObject(with: reply) as! [String: Any]
    }

    private func assertRefused(_ op: String, _ fields: [String: Any], file: StaticString = #filePath, line: UInt = #line) async {
        do {
            try await ask(op, fields)
            XCTFail("\(op) took \(fields)", file: file, line: line)
        } catch {
            XCTAssertEqual((error as NSError).domain, "LexyHost", file: file, line: line)
        }
    }

    func testOnlyLinksThatLexyUsesOpen() async throws {
        StageApplication.schemes = ["https", "maps"]
        for (op, url) in [
            ("link", "https://apps.apple.com/us/app/lexus/id1468484450"), ("link", "https://ctlexusapp.com/shop"), ("link", "https://expo.dev/docs"),
            ("open", "maps://?q=Lexus"), ("open", "https://maps.apple.com/?q=1"), ("open", "https://www.google.com/maps"), ("open", "https://waze.com/ul"),
        ] {
            let reply = try await ask(op, ["url": url])
            XCTAssertEqual(reply["opened"] as? Bool, true, url)
        }
        XCTAssertEqual(StageApplication.opened.count, 7)
        // The app that opens it can be gone
        let gone = try await ask("open", ["url": "waze://?ll=1,2"])
        XCTAssertEqual(gone["opened"] as? Bool, false)
        for (op, url) in [
            ("link", "http://expo.dev"), ("link", "https://expo.dev.example.com"), ("link", "https://user@expo.dev"), ("link", "https://:word@expo.dev"), ("link", "https://expo.dev:8443"), ("link", "https:expo.dev"),
            ("link", "maps://?q=1"), ("link", "https://www.google.com"), ("open", "https://expo.dev"), ("open", "tel:911"), ("open", "http://maps.apple.com"), ("open", "maps.apple.com"), ("open", ""),
        ] {
            await assertRefused(op, ["url": url])
        }
        XCTAssertEqual(StageApplication.opened.count, 8)
    }

    func testTheDeviceSaysWhatItHas() async throws {
        StageApplication.schemes = ["maps", "waze"]
        let installed = try await ask("installed")
        XCTAssertEqual(installed as? [String: Bool], ["apple": true, "google": false, "waze": true])
        let device = try await ask("device")
        XCTAssertEqual(device["model"] as? String, "Mac")
        XCTAssertEqual(Set(device.keys), ["model", "osVersion", "hardwareId", "locale", "timezone"])
        XCTAssertFalse(device.values.contains { ($0 as? String)?.isEmpty != false })
        try await ask("copy", ["text": "Lexy report"])
        XCTAssertEqual(StagePasteboard.copied, "Lexy report")
    }

    func testARequestThatMakesNoSenseIsRefused() async throws {
        for (op, fields) in [
            ("unknown", [:]), ("copy", [:]), ("copy", ["text": 1]), ("wait", ["ms": -1]), ("wait", ["ms": 3001]), ("observe", ["limit": "all"]),
        ] as [(String, [String: Any])] {
            await assertRefused(op, fields)
        }
        do {
            _ = try await LexyNative.answer("[]")
            XCTFail("a list is no request")
        } catch {}
        try await ask("wait", ["ms": 0])
    }

    func testEachHapticIsUIKitsOwn() async throws {
        replace(UISelectionFeedbackGenerator.self, #selector(UISelectionFeedbackGenerator.selectionChanged as (UISelectionFeedbackGenerator) -> () -> Void), with: NSObject.self, #selector(NSObject.stageSelection))
        replace(UINotificationFeedbackGenerator.self, #selector(UINotificationFeedbackGenerator.notificationOccurred(_:) as (UINotificationFeedbackGenerator) -> (UINotificationFeedbackGenerator.FeedbackType) -> Void), with: NSObject.self, #selector(NSObject.stageNotification(_:)))
        replace(UIImpactFeedbackGenerator.self, #selector(UIImpactFeedbackGenerator.impactOccurred as (UIImpactFeedbackGenerator) -> () -> Void), with: NSObject.self, #selector(NSObject.stageImpact))
        for (style, felt) in [("selection", "selection"), ("impact-light", "impact"), ("impact-medium", "impact"), ("success", "notification 0"), ("error", "notification 2")] {
            NSObject.felt = []
            try await ask("haptic", ["style": style])
            XCTAssertEqual(NSObject.felt, [felt], style)
        }
    }

    func testAnAddressIsOneLine() async throws {
        replace(NSClassFromString("CLGeocoder")!, NSSelectorFromString("reverseGeocodeLocation:completionHandler:"), with: NSObject.self, #selector(NSObject.stageGeocode(_:completionHandler:)))
        for (number, street, name, line) in [
            ("1", "Infinite Loop", "Apple", "1 Infinite Loop"), (" 1 ", " Infinite Loop ", nil, "1 Infinite Loop"), ("100", "100 Main St", nil, "100 Main St"), ("10", "100th St", nil, "10 100th St"),
            (nil, "Highway 1", nil, "Highway 1"), ("5", "5", nil, "5"), (nil, nil, " Golden Gate Park ", "Golden Gate Park"), ("7", " ", nil, ""),
        ] as [(String?, String?, String?, String)] {
            Placemark.words = (number, street, name)
            let reply = try await ask("geocode", ["latitude": 37.33, "longitude": -122.01])
            XCTAssertEqual(reply["line"] as? String, line)
        }
        XCTAssertEqual(Placemark.asked?.coordinate.latitude, 37.33)
    }

    func testIOSCanTakeBackTheTimeInTheBackground() async throws {
        let answer = try await BackgroundTime.hold("Test") {
            await MainActor.run {
                XCTAssertEqual(StageApplication.tasks.count, 1)
                StageApplication.tasks.values.first?()
                XCTAssertTrue(StageApplication.tasks.isEmpty)
            }
            return "went on"
        }
        XCTAssertEqual(answer, "went on")
    }

    // MARK: - Timings

    private func report(_ clock: RouteClock, limit: Int = 500) -> [[String: Any]] {
        clock.report(limit: limit)["metrics"] as! [[String: Any]]
    }

    func testAScreenIsTimedFromItsRouteToTheNextFrame() throws {
        StageDefaults.stage.set(nil, forKey: "lexy.routeSamples")
        let clock = RouteClock(), frame = { _ = clock.perform(NSSelectorFromString("tick")) }
        clock.screenChanged("status")
        // Nothing drew the first one
        clock.screenChanged("specs")
        frame()
        frame()
        clock.screenChanged("settings")
        frame()
        let samples = report(clock)
        XCTAssertEqual(samples.map { $0["route"] as? String }, ["settings", "specs"])
        XCTAssertEqual(samples.map { $0["category"] as? String }, ["navigation", "appStartup"])
        XCTAssertEqual(report(clock, limit: 1).count, 1)
        XCTAssertEqual(report(clock, limit: -1).count, 0)
        // A launch starts with the process, and a screen with its route
        XCTAssertGreaterThan(samples[1]["value"] as! Double, samples[0]["value"] as! Double)
        XCTAssertGreaterThanOrEqual(samples[0]["value"] as! Double, 0)
        turn { StageDefaults.stage.data(forKey: "lexy.routeSamples") != nil }
        // The next launch still has them
        turn { self.report(RouteClock()).count == 2 }
    }

    func testTheAppHearsOfTheScreensThatItsOwnClockTimed() async throws {
        RouteClock.shared.screenChanged("map")
        RouteClock.shared.perform(NSSelectorFromString("tick"))
        let reply = try await ask("observe", ["limit": 1])
        XCTAssertEqual((reply["metrics"] as? [[String: Any]])?.map { $0["route"] as? String }, ["map"])
        XCTAssertEqual(reply["session"] as? String, RouteClock.shared.report(limit: 0)["session"] as? String)
    }

    func testTimingsLastAWeek() throws {
        let now = Date().timeIntervalSince1970
        let ages = [1, 6.9, 7.1].map { ["time": now - $0 * 86400, "route": "\($0)"] as [String: Any] }
        let keep = { (samples: [[String: Any]]) in
            StageDefaults.stage.set(try! PropertyListSerialization.data(fromPropertyList: samples, format: .binary, options: 0), forKey: "lexy.routeSamples")
        }
        keep(ages)
        XCTAssertEqual(report(RouteClock()).map { $0["route"] as? String }, ["1.0", "6.9"])
        keep(Array(repeating: ages[0], count: 300))
        let clock = RouteClock()
        clock.screenChanged("status")
        clock.perform(NSSelectorFromString("tick"))
        XCTAssertEqual(report(clock).count, 200)
        XCTAssertEqual(report(clock)[0]["route"] as? String, "status")
        StageDefaults.stage.set(Data("no list".utf8), forKey: "lexy.routeSamples")
        XCTAssertEqual(report(RouteClock()).count, 0)
    }
}

/// An address as Apple's servers answer it
final class Placemark: CLPlacemark, @unchecked Sendable {
    nonisolated(unsafe) static var words: (number: String?, street: String?, name: String?)
    nonisolated(unsafe) static var asked: CLLocation?
    override var subThoroughfare: String? { Self.words.number }
    override var thoroughfare: String? { Self.words.street }
    override var name: String? { Self.words.name }
}

extension NSObject {
    nonisolated(unsafe) static var felt: [String] = []
    @objc func stageSelection() { Self.felt.append("selection") }
    @objc func stageNotification(_ type: Int) { Self.felt.append("notification \(type)") }
    @objc func stageImpact() { Self.felt.append("impact") }

    @objc func stageGeocode(_ location: CLLocation, completionHandler: @escaping (NSArray?, NSError?) -> Void) {
        Placemark.asked = location
        completionHandler([uninitialized(Placemark.self)], nil)
    }
}
