import Device
@testable import LocalLexyHost
import UIKit
import XCTest

/// What each hatch does to its view, driven by Exact's own hatch host
@MainActor
final class HatchTests: XCTestCase {
    private lazy var stage = Stage()

    private func shown(_ view: UIView) -> CALayer { view.layer.presentation()! }

    // MARK: - Ownership

    /// Exact writes these from the Contract whenever it styles a view, so what a hatch sets there lasts only until then
    func testNoHatchSetsWhatTheContractHasAnAttributeFor() throws {
        let owned: [(String, (UIView) -> AnyHashable?)] = [
            ("overflow", { $0.clipsToBounds }), ("border-radius", { $0.layer.cornerRadius }),
            ("background-color", { $0.backgroundColor }), ("opacity", { $0.alpha }), ("z-index", { $0.layer.zPosition }),
            ("transform", { "\($0.transform)" }),
        ]
        let app = URL(fileURLWithPath: ProcessInfo.processInfo.environment["LEXY_APP"]!).appendingPathComponent("app.json")
        let manifest = try JSONSerialization.jsonObject(with: Data(contentsOf: app)) as! [String: Any]
        let words = (manifest["hatches"] as! [String: Any]).keys.sorted()
        XCTAssertFalse(words.isEmpty)
        for word in words {
            for view in [UIView(), UIControl(), UIScrollView(), UITextField(), UIImageView(), UILabel()] {
                let before = owned.map { $0.1(view) }
                stage.mount(word, view)
                for ((attribute, value), before) in zip(owned, before) {
                    XCTAssertEqual(value(view), before, "\(word) sets \(attribute) of \(type(of: view))")
                }
                stage.remove(view)
            }
        }
    }

    // MARK: - Motion

    private static let motionRate = CAFrameRateRange(minimum: 80, maximum: 120, preferred: 120)

    private func animation(on view: UIView) -> CAAnimation? {
        view.layer.animationKeys()?.compactMap { view.layer.animation(forKey: $0) }.first
    }

    func testADisclosureOpensInStepWithWhatItPushesAway() throws {
        let detail = stage.mount("disclosure", UIView(), at: CGRect(x: 0, y: 100, width: 300, height: 0))
        let below = stage.mount("reflow", UIView(), at: CGRect(x: 0, y: 100, width: 300, height: 40))
        let resize = { (height: CGFloat) in
            self.stage.commit {
                self.stage.place(detail, CGRect(x: 0, y: 100, width: 300, height: height))
                self.stage.place(below, CGRect(x: 0, y: 100 + height, width: 300, height: 40))
            }
        }
        resize(200)
        XCTAssertEqual(try XCTUnwrap(animation(on: detail)).preferredFrameRateRange, Self.motionRate)
        let reflow = try XCTUnwrap(animation(on: below) as? CABasicAnimation)
        XCTAssertEqual(reflow.keyPath, "position.y")
        XCTAssertEqual(reflow.preferredFrameRateRange, Self.motionRate)
        for time in [0.05, 0.1, 0.15] {
            stage.advance(0.05)
            XCTAssertEqual(shown(detail).frame.minY, 100, accuracy: 0.01)
            XCTAssertEqual(shown(below).frame.minY, shown(detail).frame.maxY, accuracy: 0.01, "after \(time) s")
        }
        XCTAssertEqual(shown(detail).frame.height, 100, accuracy: 1)
        // Close it again before it is open
        resize(0)
        XCTAssertEqual(shown(detail).frame.height, 100, accuracy: 1)
        XCTAssertEqual(shown(below).frame.minY, 200, accuracy: 1)
        stage.advance(0.3)
        XCTAssertEqual(shown(detail).frame.height, 0, accuracy: 0.01)
        XCTAssertEqual(shown(below).frame.minY, 100, accuracy: 0.01)
    }

    /// Collapsing a disclosure near the bottom shrinks contentSize and clamps contentOffset; follow that clamp in step
    func testACollapsingDisclosureEasesTheScrollClamp() {
        stage.scroll.contentSize = CGSize(width: Stage.width, height: 1500)
        let detail = stage.mount("disclosure", UIView(), at: CGRect(x: 0, y: 900, width: 300, height: 240))
        let below = stage.mount("reflow", UIView(), at: CGRect(x: 0, y: 1140, width: 300, height: 100))
        let maxOffset = { self.stage.scroll.contentSize.height - self.stage.scroll.bounds.height }
        stage.scroll.contentOffset = CGPoint(x: 0, y: maxOffset())
        stage.advance(0)
        let screenY = { self.shown(below).frame.minY - self.shown(self.stage.scroll).bounds.origin.y }
        let startScreenY = screenY()
        stage.commit {
            // Simulate UIKit clamping contentOffset when Exact shrinks contentSize inside a non-animated revision
            self.stage.scroll.contentSize.height -= 200
            self.stage.scroll.contentOffset.y = maxOffset()
            self.stage.place(detail, CGRect(x: 0, y: 900, width: 300, height: 40))
            self.stage.place(below, CGRect(x: 0, y: 940, width: 300, height: 100))
        }
        for time in [0.05, 0.1, 0.15, 0.25, 0.3] {
            stage.advance(time == 0.25 ? 0.1 : 0.05)
            XCTAssertEqual(screenY(), startScreenY, accuracy: 1, "below drifted after \(time) s")
        }
        XCTAssertEqual(shown(stage.scroll).bounds.origin.y, maxOffset(), accuracy: 0.5)
        // Do not fight a finger dragging the scroll view
        stage.scroll.contentSize.height = 1500
        stage.scroll.contentOffset.y = maxOffset()
        stage.advance(0)
        stage.scroll.isHeld = true
        stage.commit {
            self.stage.scroll.contentSize.height = 1300
            self.stage.scroll.contentOffset.y = maxOffset()
            self.stage.place(detail, CGRect(x: 0, y: 900, width: 300, height: 240))
        }
        XCTAssertEqual(shown(stage.scroll).bounds.origin.y, maxOffset(), accuracy: 0.5)
        stage.scroll.isHeld = false
    }

    /// Nothing reads a presentation layer before an interrupted tap arrives, so the in-flight animation must pin its target
    func testADisclosureAndGlideTurnBackFromWhereTheyAre() {
        let detail = stage.mount("disclosure", UIView(), at: CGRect(x: 0, y: 100, width: 300, height: 0))
        stage.place(detail, CGRect(x: 0, y: 100, width: 300, height: 200))
        stage.advance(0.15)
        stage.place(detail, CGRect(x: 0, y: 100, width: 300, height: 0))
        XCTAssertEqual(shown(detail).frame.height, 100, accuracy: 1)

        let body = stage.mount("body-glide", UIView(), ["still": "false"], at: CGRect(x: 0, y: 0, width: 300, height: 500))
        stage.place(body, CGRect(x: 0, y: 80, width: 300, height: 500))
        stage.advance(0.1)
        stage.place(body, CGRect(x: 0, y: 0, width: 300, height: 500))
        let turnedAt = shown(body).frame.minY
        XCTAssertTrue((10...70).contains(turnedAt), "expected mid-flight position, got \(turnedAt)")
    }

    func testABodyGlidesFromWhereItIs() {
        let body = stage.mount("body-glide", UIView(), ["still": "false"], at: CGRect(x: 0, y: 0, width: 300, height: 500))
        stage.place(body, CGRect(x: 0, y: 80, width: 300, height: 500))
        XCTAssertEqual(animation(on: body)?.preferredFrameRateRange, Self.motionRate)
        XCTAssertEqual(shown(body).frame.minY, 0, accuracy: 0.01)
        stage.advance(0.1)
        let halfway = shown(body).frame.minY
        XCTAssertTrue((10...70).contains(halfway), "\(halfway)")
        // The banner leaves again while it glides
        stage.place(body, CGRect(x: 0, y: 0, width: 300, height: 500))
        XCTAssertEqual(shown(body).frame.minY, halfway, accuracy: 0.01)
        stage.advance(2)
        XCTAssertEqual(shown(body).frame.minY, 0, accuracy: 0.01)
        stage.update(body, ["still": "true"])
        stage.place(body, CGRect(x: 0, y: 80, width: 300, height: 500))
        XCTAssertEqual(shown(body).frame.minY, 80, accuracy: 0.01)
    }

    func testOnlyAMoveOnScreenAtTheSameWidthAnimates() {
        for hatch in ["body-glide", "reflow", "disclosure"] {
            var frame = CGRect(x: 0, y: 100, width: 300, height: 40)
            let view = stage.mount(hatch, UIView(), at: frame)
            let animations = { () -> [String]? in
                defer { view.layer.removeAllAnimations() }
                return view.layer.animationKeys()
            }
            let move = { (width: CGFloat) in
                frame = CGRect(x: 0, y: frame.minY + 50, width: width, height: frame.height + 50)
                self.stage.place(view, frame)
            }
            XCTAssertNil(animations(), "\(hatch) moved in the first layout")
            move(280)
            XCTAssertNil(animations(), "\(hatch) moved in a fold")
            UIView.animate(withDuration: 0.3) {
                move(280)
            }
            XCTAssertNil(animations(), "\(hatch) stacked an animation during a UIKit transition")
            for key in ["position", "bounds.size", "exact.fold"] {
                let motion = CABasicAnimation(keyPath: "position")
                motion.duration = 0.3
                view.layer.add(motion, forKey: key)
                move(280)
                XCTAssertEqual(animations(), [key], "\(hatch) stacked an animation on \(key)")
            }
            stage.place(view, frame)
            XCTAssertNil(animations(), "\(hatch) moved without a change")
            StageScene.state = .background
            move(280)
            XCTAssertNil(animations(), "\(hatch) moved in the background")
            StageScene.state = .foregroundActive
            Device.isReduceMotionEnabled = true
            move(280)
            XCTAssertNil(animations(), "\(hatch) moved with Reduce Motion")
            Device.isReduceMotionEnabled = false
            view.removeFromSuperview()
            move(280)
            XCTAssertNil(animations(), "\(hatch) moved in a tab that is not selected")
            stage.scroll.addSubview(view)
            StageScene.state = .foregroundInactive
            move(280)
            XCTAssertEqual(animations()?.count, 1, "\(hatch) stood still under Control Center")
            StageScene.state = .foregroundActive
        }
    }

    func testAChevronTurnsOnFromItsAngle() {
        let chevron = stage.mount("chevron", UIImageView(), ["open": "false"])
        let angle = { self.shown(chevron).value(forKeyPath: "transform.rotation.z") as! Double }
        XCTAssertEqual(angle(), 0)
        stage.update(chevron, ["open": "true"])
        XCTAssertEqual(animation(on: chevron)?.preferredFrameRateRange, Self.motionRate)
        stage.advance(0.15)
        XCTAssertEqual(angle(), .pi / 4, accuracy: 0.02)
        stage.update(chevron, ["open": "false"])
        XCTAssertEqual(angle(), .pi / 4, accuracy: 0.02)
        stage.advance(0.3)
        XCTAssertEqual(angle(), 0, accuracy: 0.02)
        Device.isReduceMotionEnabled = true
        stage.update(chevron, ["open": "true"])
        XCTAssertEqual(angle(), .pi / 2, accuracy: 0.02)
        // One that is open from the start has nothing to turn from
        Device.isReduceMotionEnabled = false
        stage.remove(chevron)
        chevron.layer.removeAllAnimations()
        stage.mount("chevron", chevron, ["open": "true"])
        XCTAssertEqual(angle(), .pi / 2, accuracy: 0.02)
        // The angle is the animation's, so it has to stay on the layer
        XCTAssertEqual(chevron.layer.animation(forKey: "lexy.turn")?.isRemovedOnCompletion, false)
    }

    func testABannerFadesInUnlessItCameWithItsScreen() {
        let scroll = StageScroll()
        var first: UIView!
        let open = {
            self.stage.commit {
                self.stage.mount("vertical", scroll, in: self.stage.root.view)
                first = self.stage.mount("banner", UIView(), in: scroll)
            }
        }
        open()
        XCTAssertNil(first.layer.animationKeys())
        let banner = stage.mount("banner", UIView(), in: scroll)
        XCTAssertEqual(animation(on: banner)?.preferredFrameRateRange, .default)
        XCTAssertEqual(shown(banner).opacity, 0, accuracy: 0.001)
        stage.advance(0.24)
        XCTAssertLessThan(shown(banner).opacity, 1)
        stage.advance(0.02)
        XCTAssertEqual(shown(banner).opacity, 1)
        banner.layer.removeAllAnimations()
        stage.update(banner, ["still": "true"])
        XCTAssertNil(banner.layer.animationKeys())
        let still = stage.mount("banner", UIView(), ["still": "true"], in: scroll)
        stage.advance(0.21)
        XCTAssertEqual(shown(still).opacity, 1)
        StageScene.state = .background
        XCTAssertNil(stage.mount("banner", UIView(), in: scroll).layer.animationKeys())
        StageScene.state = .foregroundActive
        XCTAssertNotNil(stage.mount("banner", UIView(), in: stage.root.view).layer.animationKeys())
        // A later screen can have its scroll view at the address of one that is gone
        stage.remove(scroll)
        open()
        XCTAssertNil(first.layer.animationKeys())
    }

    func testTheFirstPictureOfTheCarFadesIn() {
        let draw = { (side: CGFloat) in UIGraphicsImageRenderer(size: CGSize(width: side, height: side)).image { _ in }.cgImage }
        let picture = draw(1), larger = draw(2)
        let view = stage.mount("vehicle-image", UIImageView(), ["still": "false"])
        let fades = { () -> Bool in
            defer { view.layer.removeAllAnimations() }
            return view.layer.animation(forKey: "lexy.firstImage") != nil
        }
        view.layer.contents = picture
        XCTAssertTrue(fades())
        // A larger one of an unfolded Duo takes its place at once
        view.layer.contents = larger
        XCTAssertFalse(fades())
        view.layer.contents = nil
        view.layer.contents = picture
        XCTAssertTrue(fades())
        view.layer.contents = nil
        view.removeFromSuperview()
        view.layer.contents = picture
        XCTAssertFalse(fades())
        stage.scroll.addSubview(view)
        view.layer.contents = nil
        stage.update(view, ["still": "true"])
        view.layer.contents = picture
        XCTAssertFalse(fades())
        stage.update(view, ["still": "false"])
        view.layer.contents = nil
        stage.remove(view)
        view.layer.contents = picture
        XCTAssertFalse(fades())
    }

    // MARK: - The app

    private func root(session: String = "", screen: String = "", serial: Int = 0, title: String = "") -> [String: String] {
        ["session": session, "screen": screen, "serial": "\(serial)", "title": title, "message": "Why \(title)"]
    }

    func testASignInAndASignOutFadeTheWholeWindow() {
        let view = stage.mount("root", UIView(), root())
        let fades = { () -> Bool in
            defer { self.stage.root.view.layer.removeAllAnimations() }
            return self.stage.root.view.layer.animation(forKey: kCATransition) != nil
        }
        // The first screen after a launch is no change
        stage.update(view, root(session: "login"))
        XCTAssertFalse(fades())
        stage.update(view, root(session: "vehicle"))
        XCTAssertTrue(fades())
        stage.update(view, root(session: "vehicle", screen: "specs"))
        XCTAssertFalse(fades())
        StageScene.state = .foregroundInactive
        stage.update(view, root(session: "login"))
        XCTAssertFalse(fades())
        StageScene.state = .foregroundActive
        Device.isReduceMotionEnabled = true
        stage.update(view, root(session: "vehicle"))
        XCTAssertFalse(fades())
    }

    func testAChangeOfScreenIsTimed() {
        let view = stage.mount("root", UIView(), root(screen: "status"))
        let last = { () -> String? in
            RouteClock.shared.perform(NSSelectorFromString("tick"))
            return (RouteClock.shared.report(limit: 1)["metrics"] as! [[String: Any]]).first?["route"] as? String
        }
        XCTAssertEqual(last(), "status")
        stage.update(view, root(screen: "specs"))
        XCTAssertEqual(last(), "specs")
    }

    func testFailuresShowOneAfterAnother() {
        let view = stage.mount("root", UIView(), root())
        let controller = stage.root
        stage.update(view, root(serial: 1, title: "First"))
        stage.update(view, root(screen: "specs", serial: 1, title: "First"))
        stage.advance(0.1)
        XCTAssertEqual([controller.alert?.title, controller.alert?.message], ["First", "Why First"])
        // These arrive while it is up
        stage.update(view, root(serial: 2, title: "Second"))
        stage.update(view, root(serial: 3, title: "Third"))
        stage.advance(1)
        XCTAssertEqual(controller.alerts.count, 1)
        for title in ["Second", "Third"] {
            controller.press("OK")
            stage.advance(0.1)
            XCTAssertEqual(controller.alert?.title, title)
        }
        controller.press("OK")
        stage.advance(1)
        XCTAssertNil(controller.alert)

        // A sheet that is on its way out would take its alert along
        let sheet = StageController()
        controller.view.addSubview(sheet.view)
        controller.sheet = sheet
        sheet.isLeaving = true
        stage.update(view, root(serial: 4, title: "Fourth"))
        stage.advance(1)
        XCTAssertTrue(sheet.alerts.isEmpty && controller.alerts.count == 3)
        sheet.isLeaving = false
        stage.advance(0.1)
        XCTAssertEqual(sheet.alert?.title, "Fourth")
        controller.sheet = nil

        // The app's root can end before an alert is up
        stage.update(view, root(serial: 5, title: "Fifth"))
        stage.remove(view)
        stage.advance(0.1)
        let next = stage.mount("root", UIView(), root())
        stage.update(next, root(serial: 6, title: "Sixth"))
        stage.advance(0.1)
        XCTAssertEqual(controller.alerts.map(\.title), ["First", "Second", "Third", "Sixth"])
    }

    // MARK: - Forms

    private func field(_ content: UITextContentType, _ key: UIReturnKeyType) -> StageField {
        let field = StageField()
        field.textContentType = content
        field.returnKeyType = key
        return field
    }

    func testTheFieldsOfTheSignInLeadToEachOther() {
        let email = stage.mount("login-field", field(.emailAddress, .next), ["open": "true"])
        let password = stage.mount("login-field", field(.password, .go), ["open": "false"])
        turn()
        XCTAssertTrue(StageField.focused === email)
        email.sendActions(for: .editingDidEndOnExit)
        XCTAssertTrue(StageField.focused === password)
        StageField.focused = nil
        password.sendActions(for: .editingDidEndOnExit)
        XCTAssertNil(StageField.focused)
        for field in [email, password] {
            XCTAssertTrue(field.enablesReturnKeyAutomatically)
            XCTAssertTrue(field.inputAssistantItem.leadingBarButtonGroups.isEmpty && field.inputAssistantItem.trailingBarButtonGroups.isEmpty)
            XCTAssertEqual(field.textRect(forBounds: field.bounds).minX, 16)
        }
    }

    func testANewCodeTakesTheKeyboardOnce() {
        let code = stage.mount("login-field", field(.oneTimeCode, .done), ["refresh": "false"])
        let focuses = { () -> Bool in
            turn()
            defer { StageField.focused = nil }
            return StageField.focused === code
        }
        XCTAssertFalse(focuses())
        stage.update(code, ["refresh": "true"])
        XCTAssertTrue(focuses())
        stage.update(code, ["refresh": "true", "open": "true"])
        XCTAssertFalse(focuses())
        // The person can go back before the field takes it
        stage.update(code, ["refresh": "false"])
        stage.update(code, ["refresh": "true"])
        stage.update(code, ["refresh": "false"])
        XCTAssertFalse(focuses())
        stage.update(code, ["refresh": "true"])
        code.removeFromSuperview()
        XCTAssertFalse(focuses())
    }

    func testTheWholeFormShowsAboveTheKeyboard() {
        let frame = CGRect(x: 20, y: 400, width: 300, height: 200)
        let form = stage.mount("field-group", UIView(), ["message": ""], at: frame)
        let email = field(.emailAddress, .next)
        form.addSubview(email)
        let reveals = { () -> [CGRect] in
            turn()
            defer { self.stage.scroll.revealed = [] }
            return self.stage.scroll.revealed
        }
        let events = [UIResponder.keyboardWillShowNotification, UIResponder.keyboardDidShowNotification, UITextField.textDidBeginEditingNotification]
        for name in events {
            NotificationCenter.default.post(name: name, object: nil)
        }
        XCTAssertEqual(reveals(), [], "another form has the keyboard")
        StageField.focused = email
        for name in events {
            NotificationCenter.default.post(name: name, object: nil)
            XCTAssertEqual(reveals(), [frame.insetBy(dx: 0, dy: -12)])
        }
        stage.scroll.isHeld = true
        NotificationCenter.default.post(name: events[0], object: nil)
        XCTAssertEqual(reveals(), [], "it scrolled under a finger")
        stage.scroll.isHeld = false

        // A notice makes the form taller, and says itself
        Device.announced = []
        stage.update(form, ["message": "Wrong password"])
        XCTAssertEqual(reveals().count, 1)
        stage.update(form, ["message": "Wrong password", "other": "changed"])
        XCTAssertEqual(reveals(), [])
        stage.update(form, ["message": ""])
        XCTAssertEqual(reveals(), [])
        XCTAssertEqual(Device.announced, ["Wrong password"])
        // Another one can come, or the person can leave, before it does
        stage.update(form, ["message": "No network"])
        stage.update(form, ["message": "Too many attempts"])
        XCTAssertEqual(reveals().count, 1)
        stage.update(form, ["message": "Wrong password"])
        form.removeFromSuperview()
        XCTAssertEqual(reveals(), [])
        XCTAssertEqual(Device.announced, ["Wrong password", "Too many attempts"])
        stage.remove(form)
        stage.scroll.addSubview(form)
        NotificationCenter.default.post(name: events[0], object: nil)
        XCTAssertEqual(reveals(), [], "a form that is gone still listens")
    }

    // MARK: - Rows, buttons and sheets

    func testARowShowsThatItIsHeldAsUIKitsDo() throws {
        let row = stage.mount("list-row", SceneControl())
        let cell = try XCTUnwrap(row.subviews.first as? UICollectionViewListCell)
        XCTAssertTrue(cell.accessibilityElementsHidden && !cell.isUserInteractionEnabled)
        XCTAssertEqual(cell.frame, row.bounds)
        let label = stage.mount("disclosure-label", SceneControl())
        let isHeld = { [cell.isHighlighted, label.alpha < 0.7] }
        for (event, expected) in [
            (.touchDown, true), (.touchDragExit, false), (.touchDragEnter, true), (.touchCancel, false),
            (.touchDown, true), (.touchUpInside, false), (.touchDown, true), (.touchUpOutside, false),
        ] as [(UIControl.Event, Bool)] {
            row.sendActions(for: event)
            label.sendActions(for: event)
            XCTAssertEqual(isHeld(), [expected, expected], "\(event)")
        }
        // Another look at the row adds nothing
        stage.update(row, ["changed": "true"])
        XCTAssertEqual(row.subviews.count, 1)
    }

    /// A scroll view that only scrolls vertically leaves a sideways drag to the row it starts on, whose tap it would end as
    func testASidewaysDragIsNoTap() throws {
        let drag = try XCTUnwrap(stage.scroll.gestureRecognizers?.last as? UIPanGestureRecognizer)
        let delegate = try XCTUnwrap(drag.delegate)
        XCTAssertTrue(stage.scroll.alwaysBounceVertical && drag.cancelsTouchesInView)
        replace(UIPanGestureRecognizer.self, #selector(UIPanGestureRecognizer.velocity(in:)), with: UIPanGestureRecognizer.self, #selector(UIPanGestureRecognizer.stageVelocity(in:)))
        for (velocity, begins) in [(CGPoint(x: 30, y: 10), true), (CGPoint(x: -30, y: 10), true), (CGPoint(x: 10, y: -30), false)] {
            StageTouch.velocity = velocity
            XCTAssertEqual(delegate.gestureRecognizerShouldBegin?(drag), begins, "\(velocity)")
        }
        let touch = StageTouch()
        for (view, takes) in [(SceneControl(), true), (UIButton(), false), (UIView(), false)] as [(UIView, Bool)] {
            touch.stageView = view
            XCTAssertEqual(delegate.gestureRecognizer?(drag, shouldReceive: touch), takes)
        }
        XCTAssertEqual(delegate.gestureRecognizer?(drag, shouldRecognizeSimultaneouslyWith: UITapGestureRecognizer()), true)
    }

    /// As at sunset
    func testASwitchToDarkDisturbsNothing() {
        let picture = stage.mount("vehicle-image", UIImageView(), ["still": "false"])
        picture.layer.contents = UIGraphicsImageRenderer(size: CGSize(width: 1, height: 1)).image { _ in }.cgImage
        let chevron = stage.mount("chevron", UIImageView(), ["open": "false"])
        stage.update(chevron, ["open": "true"])
        let value = stage.mount("copy-menu", UIView(), ["copyable": "true"]), label = stage.mount("disclosure-label", SceneControl())
        stage.advance(0.1)
        let state = { () -> [AnyHashable?] in
            var handlers = 0
            label.enumerateEventHandlers { _, _, _, _ in handlers += 1 }
            return [
                picture.layer.animation(forKey: "lexy.firstImage")?.beginTime, chevron.layer.animation(forKey: "lexy.turn")?.beginTime,
                value.interactions.first.map { ObjectIdentifier($0) }, value.interactions.count, handlers, self.stage.scroll.gestureRecognizers?.count,
            ]
        }
        let before = state()
        XCTAssertFalse(before.contains(nil), "\(before)")
        stage.switchAppearance()
        XCTAssertEqual(state(), before)
    }

    func testAnIconIsLoweredOnceForEachFaceThatExactDraws() {
        var face = UIButton.Configuration.gray()
        face.image = UIImage(systemName: "car")
        let button = stage.mount("icon-offset", UIButton(configuration: face))
        let insets = { button.configuration!.image!.alignmentRectInsets }
        let top = face.image!.alignmentRectInsets.top, bottom = face.image!.alignmentRectInsets.bottom
        stage.update(button, ["changed": "true"])
        XCTAssertEqual([insets().top, insets().bottom], [top - 1, bottom + 1])
        stage.redraw(button, face)
        XCTAssertEqual([insets().top, insets().bottom], [top - 1, bottom + 1])
    }

    func testAValueCanBeCopied() throws {
        let label = UILabel(), hidden = UILabel(), mark = UIView(), group = UIView()
        (label.text, hidden.text, hidden.isHidden, mark.accessibilityLabel) = ("1.0.1", "Hidden", true, "Lexy")
        [label, hidden, mark].forEach(group.addSubview)
        stage.mount("copy-menu", group, ["copyable": "false"])
        group.isUserInteractionEnabled = false
        let menus = { group.interactions.compactMap { $0 as? UIEditMenuInteraction } }
        let menu = { () -> UIMenu? in
            XCTAssertEqual(menus().count, 1)
            let interaction = menus()[0]
            return interaction.delegate?.editMenuInteraction?(interaction, menuFor: UIEditMenuConfiguration(identifier: nil, sourcePoint: .zero), suggestedActions: [])
        }
        let copied = { () throws -> String? in
            StagePasteboard.copied = nil
            try XCTUnwrap(menu()?.children.first as? UIAction).performWithSender(nil, target: nil)
            return StagePasteboard.copied
        }
        stage.update(group, ["copyable": "true"])
        XCTAssertTrue(group.isUserInteractionEnabled)
        XCTAssertEqual(try copied(), "1.0.1\nLexy")
        stage.update(group, ["copyable": "true", "report": "launch 120 ms"])
        XCTAssertEqual(try copied(), "launch 120 ms")
        stage.update(group, ["copyable": "true"])
        [label, hidden, mark].forEach { $0.removeFromSuperview() }
        XCTAssertNil(menu(), "there is nothing to copy")
        stage.update(group, ["copyable": "false"])
        XCTAssertTrue(menus().isEmpty && !group.isUserInteractionEnabled)
        XCTAssertFalse((group.gestureRecognizers ?? []).contains { $0 is UILongPressGestureRecognizer })
    }

    func testALongPressOpensTheCopyMenuUnderTheFinger() throws {
        let view = stage.mount("copy-menu", UIView(), ["copyable": "true"])
        let menu = try XCTUnwrap(view.interactions.compactMap { $0 as? UIEditMenuInteraction }.first?.delegate as? CopyMenu)
        XCTAssertTrue(view.gestureRecognizers?.contains(menu.press) == true)
        replace(UIEditMenuInteraction.self, #selector(UIEditMenuInteraction.presentEditMenu(with:)), with: UIEditMenuInteraction.self, #selector(UIEditMenuInteraction.stagePresent(with:)))
        let press = StagePress()
        for state in [UIGestureRecognizer.State.began, .changed, .ended] {
            press.stageState = state
            menu.perform(NSSelectorFromString("show:"), with: press)
        }
        XCTAssertEqual(StagePress.presented, [CGPoint(x: 30, y: 20)])
    }

    func testWhatASheetHoldsFollowsItsHeight() {
        XCTAssertEqual(stage.mount("sheet-fill", UIView(), ["sheet": "true"]).autoresizingMask, .flexibleHeight)
        XCTAssertEqual(stage.mount("sheet-fill", UIView()).autoresizingMask, .flexibleHeight)
        XCTAssertEqual(stage.mount("sheet-fill", UIView(), ["sheet": "false"]).autoresizingMask, [])
        XCTAssertEqual(stage.mount("sheet-footer", UIView()).autoresizingMask, .flexibleTopMargin)
        // UIKit dims the tint of what is behind an alert, but not of what reports the car's state
        let state = stage.mount("normal-tint", UIView())
        stage.scroll.tintAdjustmentMode = .dimmed
        XCTAssertEqual(state.tintAdjustmentMode, .normal)
    }

    /// UIKit draws nothing, and says nothing, for a name that it does not know
    func testEverySymbolExists() throws {
        let app = URL(fileURLWithPath: ProcessInfo.processInfo.environment["LEXY_APP"]!)
        let files = try FileManager.default.contentsOfDirectory(at: app, includingPropertiesForKeys: nil).filter { $0.pathExtension == "contract" }
        let source = try files.map { try String(contentsOf: $0, encoding: .utf8) }.joined()
        var names = Set(source.matches(of: #/symbol:sf/([a-z0-9.]+)/#).map { String($0.1) })
        // Those that a component puts together from its `symbol`
        names.formUnion(source.matches(of: #/symbol="([a-z0-9.]+)"/#).map { String($0.1) })
        XCTAssertGreaterThan(names.count, 10)
        for page in [["page": "settings", "developer": "true", "demo": "true"], ["page": "states"], ["page": "expo"], ["page": "session"]] {
            names.formUnion(SettingsPages.sections(page).flatMap(\.rows).compactMap(\.symbol))
        }
        XCTAssertEqual(names.filter { UIImage(systemName: $0) == nil }, [])
    }
}

final class StagePress: UILongPressGestureRecognizer {
    nonisolated(unsafe) static var presented: [CGPoint] = []
    var stageState = UIGestureRecognizer.State.possible
    override var state: UIGestureRecognizer.State {
        get { stageState }
        set {}
    }
    override func location(in view: UIView?) -> CGPoint { CGPoint(x: 30, y: 20) }
}

extension UIEditMenuInteraction {
    @objc func stagePresent(with configuration: UIEditMenuConfiguration) { StagePress.presented.append(configuration.sourcePoint) }
}

final class StageTouch: UITouch {
    nonisolated(unsafe) static var velocity = CGPoint.zero
    var stageView: UIView?
    override var view: UIView? { stageView }
}

extension UIPanGestureRecognizer {
    @objc func stageVelocity(in view: UIView?) -> CGPoint { StageTouch.velocity }
}
