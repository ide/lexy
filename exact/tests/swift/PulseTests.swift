import Device
import UIKit
import XCTest

/// The fading of what waits for a reply
@MainActor
final class PulseTests: XCTestCase {
    private lazy var stage = Stage()

    private func opacity(_ view: UIView) -> Float { view.layer.presentation()!.opacity }
    private func isPulsing(_ view: UIView) -> Bool { view.layer.animation(forKey: "lexy.pulse") != nil }

    func testWhatJoinsAPulseBlendsIntoItsPhase() {
        let lock = stage.mount("pulse", UIView(), ["pulse": "pending"])
        XCTAssertEqual(opacity(lock), 1, accuracy: 0.001)
        stage.advance(0.8)
        XCTAssertEqual(opacity(lock), 0.4, accuracy: 0.001)
        stage.advance(0.4)
        XCTAssertEqual(opacity(lock), 0.7, accuracy: 0.01)

        let engine = stage.mount("pulse", UIView(), ["pulse": "pending"])
        let climate = stage.mount("body-glide", UIView(), ["pulse": "climateWriting"])
        for view in [engine, climate] {
            XCTAssertEqual(stage.start(of: "lexy.pulse", in: view), stage.start(of: "lexy.pulse", in: lock), accuracy: 0.001)
            XCTAssertEqual(opacity(view), 1, accuracy: 0.01, "it jumped to the phase of the others")
        }
        stage.advance(0.2)
        XCTAssertEqual(opacity(engine), opacity(lock), accuracy: 0.001)
        XCTAssertEqual((1 - opacity(climate)) / 0.4, (1 - opacity(lock)) / 0.6, accuracy: 0.001)
        let phase = opacity(lock)
        stage.advance(160)
        XCTAssertEqual(opacity(lock), phase, accuracy: 0.01, "it stopped")
        // The same data again starts nothing over
        stage.update(engine, ["pulse": "pending", "other": "changed"])
        XCTAssertEqual(opacity(engine), opacity(lock), accuracy: 0.001)
    }

    func testOneThatSettlesEasesBackAndLeavesTheOthersGoing() {
        let lock = stage.mount("pulse", UIView(), ["pulse": "pending"])
        let engine = stage.mount("pulse", UIView(), ["pulse": "pending"])
        stage.advance(0.8)
        stage.update(lock, ["pulse": ""])
        XCTAssertEqual(opacity(lock), 0.4, accuracy: 0.001)
        stage.advance(0.1)
        XCTAssertTrue((0.41...0.99).contains(opacity(lock)))
        stage.advance(0.1)
        XCTAssertEqual(opacity(lock), 1, accuracy: 0.001)
        XCTAssertTrue(!isPulsing(lock) && isPulsing(engine))
        // Pulsing again takes the phase of the one that went on
        stage.update(lock, ["pulse": "pending"])
        XCTAssertEqual(stage.start(of: "lexy.pulse", in: lock), stage.start(of: "lexy.pulse", in: engine), accuracy: 0.001)
        stage.remove(engine)
        XCTAssertFalse(isPulsing(engine))
    }

    func testAPulseKeepsTheOpacityOfItsView() {
        let view = UIView()
        view.alpha = 0.5
        stage.mount("pulse", view, ["pulse": "pending"])
        stage.advance(0.8)
        XCTAssertEqual(opacity(view), 0.2, accuracy: 0.001)
    }

    func testReduceMotionHoldsEverythingStill() {
        let view = stage.mount("pulse", UIView(), ["pulse": "pending"])
        let changed = { (isReduced: Bool) in
            Device.isReduceMotionEnabled = isReduced
            NotificationCenter.default.post(name: UIAccessibility.reduceMotionStatusDidChangeNotification, object: nil)
        }
        changed(true)
        XCTAssertNil(view.layer.animationKeys())
        let late = stage.mount("pulse", UIView(), ["pulse": "pending"])
        XCTAssertNil(late.layer.animationKeys())
        changed(false)
        XCTAssertTrue(isPulsing(view) && isPulsing(late))
        stage.update(late, ["pulse": ""])
        changed(true)
        stage.update(view, ["pulse": ""])
        changed(false)
        XCTAssertFalse(isPulsing(view) || isPulsing(late))
    }

    /// iOS takes the animations of an app that it suspends
    func testAReturnToTheAppStartsAPulseAgain() {
        let view = stage.mount("pulse", UIView(), ["pulse": "pending"])
        view.layer.removeAllAnimations()
        NotificationCenter.default.post(name: UIApplication.didBecomeActiveNotification, object: nil)
        XCTAssertTrue(isPulsing(view))
        let start = stage.start(of: "lexy.pulse", in: view)
        stage.advance(0.3)
        NotificationCenter.default.post(name: UIApplication.didBecomeActiveNotification, object: nil)
        XCTAssertEqual(stage.start(of: "lexy.pulse", in: view), start, accuracy: 0.001)
    }
}
