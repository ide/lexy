// A window, a scene and an app for UIKit code in a program that has none, and a clock that a test moves
import Device
import Metal
import QuartzCore
import UIKit
import XCTest

/// What is on the screen, put there as Exact puts it: through its own HatchHost, a commit at a time
@MainActor
final class Stage {
    static let width: CGFloat = 390

    let root = StageController()
    let scroll = StageScroll(frame: CGRect(x: 0, y: 0, width: width, height: 844))
    private let top = StageView(frame: CGRect(x: 0, y: 0, width: width, height: 844))
    private let session = SessionView()
    private var nodes: [ObjectIdentifier: UInt32] = [:]
    private var lastNode: UInt32 = 0
    private var isCommitting = false
    /// Gives the layers a presentation, as the screen would
    private let renderer: CARenderer = {
        let texture = MTLTextureDescriptor.texture2DDescriptor(pixelFormat: .bgra8Unorm, width: 8, height: 8, mipmapped: false)
        texture.usage = [.renderTarget, .shaderRead]
        return CARenderer(mtlTexture: MTLCreateSystemDefaultDevice()!.makeTexture(descriptor: texture)!)
    }()

    init() {
        StageWindow.root = root
        StageScene.state = .foregroundActive
        StageField.focused = nil
        Device.isReduceMotionEnabled = false
        Clock.reset()
        // Nearly stop the layers' clock, which `advance` moves. At a speed of zero, the times of two layers would not convert.
        top.layer.speed = 1e-6
        top.layer.timeOffset = 1000
        renderer.layer = top.layer
        renderer.bounds = top.bounds
        root.view.frame = top.bounds
        top.addSubview(root.view)
        scroll.contentSize = CGSize(width: Self.width, height: 3000)
        mount("vertical", scroll, in: root.view, at: scroll.frame)
    }

    /// Applies what `change` does to the hatches together, as Exact applies a revision, with UIKit's animations off
    func commit(_ change: () -> Void) {
        if isCommitting { return change() }
        isCommitting = true
        let wereEnabled = UIView.areAnimationsEnabled
        HatchHost.of(session).withApply(session) {
            UIView.setAnimationsEnabled(false)
            defer { UIView.setAnimationsEnabled(wereEnabled) }
            change()
        }
        isCommitting = false
        CATransaction.flush()
    }

    @discardableResult
    func mount<View: UIView>(_ hatch: String, _ view: View, _ data: [String: String] = [:], in parent: UIView? = nil,
                             at frame: CGRect = CGRect(x: 0, y: 100, width: 300, height: 40)) -> View {
        lastNode += 1
        let node = lastNode
        nodes[ObjectIdentifier(view)] = node
        session.views[node] = view
        session.snapshot!.hatches[node] = (hatch, data)
        commit {
            (parent ?? scroll).addSubview(view)
            HatchHost.of(session).face(session, node)
            HatchHost.of(session).place(session, node, view, frame) { view.frame = frame }
        }
        return view
    }

    func update(_ view: UIView, _ data: [String: String]) {
        let node = nodes[ObjectIdentifier(view)]!
        session.snapshot!.hatches[node]!.data = data
        commit { HatchHost.of(session).face(session, node) }
    }

    /// Lays a view out again
    func place(_ view: UIView, _ frame: CGRect) {
        let node = nodes[ObjectIdentifier(view)]!
        commit { HatchHost.of(session).place(session, node, view, frame) { view.frame = frame } }
    }

    /// Draws a button's face again, which replaces what a hatch changed in it
    func redraw(_ button: UIButton, _ configuration: UIButton.Configuration) {
        let node = nodes[ObjectIdentifier(button)]!
        commit {
            button.configuration = configuration
            HatchHost.of(session).invalidateFace(session, node)
        }
    }

    /// Switches between light and dark, after which Exact gives every hatch what it has once more
    func switchAppearance() {
        let host = HatchHost.of(session)
        host.armAppearance()
        commit { host.flushAppearance(session) }
    }

    func remove(_ view: UIView) {
        let node = nodes.removeValue(forKey: ObjectIdentifier(view))!
        session.snapshot!.hatches[node] = nil
        session.views[node] = nil
        commit {
            HatchHost.of(session).retire(session, view)
            view.removeFromSuperview()
        }
    }

    /// Moves the time of the animations and of what the code under test puts off
    func advance(_ seconds: Double) {
        Clock.advance(seconds)
        top.layer.timeOffset += seconds
        CATransaction.flush()
    }

    /// When an animation began, on the clock that all layers share
    func start(of animation: String, in view: UIView) -> CFTimeInterval {
        view.layer.convertTime(view.layer.animation(forKey: animation)!.beginTime, to: top.layer)
    }
}

/// Runs what the main queue holds, and whatever `condition` waits for
@MainActor
func turn(until condition: () -> Bool = { true }, file: StaticString = #filePath, line: UInt = #line) {
    let deadline = Date(timeIntervalSinceNow: 10)
    repeat {
        var isOver = false
        DispatchQueue.main.async { isOver = true }
        while !isOver {
            RunLoop.main.run(mode: .default, before: Date(timeIntervalSinceNow: 0.01))
        }
        if condition() { return }
        RunLoop.main.run(mode: .default, before: Date(timeIntervalSinceNow: 0.01))
    } while deadline > .now
    XCTFail("It did not happen in ten seconds", file: file, line: line)
}

// MARK: - UIKit without an app

// UIKit makes an app, windows and scenes only for an app, so take objects that were never initialized. They answer what the
// code under test asks.
func uninitialized<Object: AnyObject>(_ type: Object.Type) -> Object {
    unsafeDowncast(class_createInstance(type, 0) as AnyObject, to: type)
}

final class StageApplication: UIApplication {
    static let stage = uninitialized(StageApplication.self)
    nonisolated(unsafe) static var state = UIApplication.State.active
    static let appDelegate = AppDelegate()
    /// The schemes that an installed app opens
    nonisolated(unsafe) static var schemes: Set<String> = []
    nonisolated(unsafe) static var opened: [URL] = []
    /// Whether opening one waits for `finishOpening`
    nonisolated(unsafe) static var isSlow = false
    nonisolated(unsafe) private static var opening: [(Bool) -> Void] = []
    /// What has asked iOS for time in the background, with how each ends when it runs out
    nonisolated(unsafe) static var tasks: [Int: () -> Void] = [:]
    nonisolated(unsafe) static var begun = 0

    override var applicationState: UIApplication.State { Self.state }
    override var delegate: UIApplicationDelegate? {
        get { Self.appDelegate }
        set {}
    }

    override func canOpenURL(_ url: URL) -> Bool { Self.schemes.contains(url.scheme ?? "") }

    override func open(_ url: URL, options: [UIApplication.OpenExternalURLOptionsKey: Any] = [:], completionHandler: (@MainActor @Sendable (Bool) -> Void)?) {
        Self.opened.append(url)
        Self.opening.append { completionHandler?($0) }
        if !Self.isSlow { Self.finishOpening() }
    }

    static func finishOpening() {
        let answers = opening
        opening = []
        for (url, answer) in zip(opened.suffix(answers.count), answers) { answer(schemes.contains(url.scheme ?? "")) }
    }

    override func beginBackgroundTask(withName name: String?, expirationHandler: (@MainActor @Sendable () -> Void)?) -> UIBackgroundTaskIdentifier {
        Self.begun += 1
        Self.tasks[Self.begun] = { MainActor.assumeIsolated { expirationHandler?() } }
        return UIBackgroundTaskIdentifier(rawValue: Self.begun)
    }

    override func endBackgroundTask(_ identifier: UIBackgroundTaskIdentifier) {
        precondition(Self.tasks.removeValue(forKey: identifier.rawValue) != nil, "a task ended twice")
    }

    @objc class func stageShared() -> UIApplication { stage }
}

/// Keeps every request from the network
private final class StageNetwork: NSObject {
    @objc class func stageEphemeral() -> URLSessionConfiguration {
        let configuration = URLSessionConfiguration.default
        configuration.protocolClasses = [Lexus.self]
        return configuration
    }
}

/// Keeps what is copied from the Mac's own pasteboard
final class StagePasteboard: UIPasteboard, @unchecked Sendable {
    static let stage = uninitialized(StagePasteboard.self)
    nonisolated(unsafe) static var copied: String?

    override var string: String? {
        get { Self.copied }
        set { Self.copied = newValue }
    }

    @objc class func stageGeneral() -> UIPasteboard { stage }
}

final class StageScene: UIWindowScene {
    static let stage = uninitialized(StageScene.self)
    nonisolated(unsafe) static var state = UIScene.ActivationState.foregroundActive
    override var activationState: UIScene.ActivationState { Self.state }
}

final class StageWindow: UIWindow {
    static let stage = uninitialized(StageWindow.self)
    nonisolated(unsafe) static var root: UIViewController?
    override var windowScene: UIWindowScene? {
        get { StageScene.stage }
        set {}
    }
    override var rootViewController: UIViewController? {
        get { Self.root }
        set {}
    }

    /// The Mac's window around this one, which UIKit would look for in an app
    @objc(_hostWindow) func hostWindow() -> AnyObject? { nil }
}

/// The top of what is on stage. Its descendants say that they are in the window.
final class StageView: UIView {}

extension UIView {
    @objc func stageWindow() -> UIWindow? {
        sequence(first: self) { $0.superview }.contains { $0 is StageView } ? StageWindow.stage : nil
    }
}

/// Keeps the alerts that it is asked to present, the last of which is up until a test presses one of its buttons
final class StageController: UIViewController {
    private(set) var alerts: [UIAlertController] = []
    private(set) var alert: UIAlertController?
    /// What else covers the screen, and whether it is on its way out
    var sheet: StageController?
    var isLeaving = false

    override var presentedViewController: UIViewController? { sheet ?? alert }
    override var isBeingDismissed: Bool { isLeaving }

    override func present(_ controller: UIViewController, animated: Bool, completion: (() -> Void)? = nil) {
        precondition(alert == nil, "UIKit refuses a second alert")
        alert = controller as? UIAlertController
        alerts.append(alert!)
        object_setClass(alert!, StageAlert.self)
    }

    func press(_ title: String, file: StaticString = #filePath, line: UInt = #line) {
        guard let action = alert?.actions.first(where: { $0.title == title }) else {
            return XCTFail("There is no \(title) in \(alert?.actions.compactMap(\.title) ?? [])", file: file, line: line)
        }
        alert = nil
        if let handler = action.value(forKey: "handler") {
            unsafeBitCast(handler as AnyObject, to: (@convention(block) (UIAlertAction) -> Void).self)(action)
        }
    }
}

/// An alert that is up, as far as the code under test can see. UIKit itself loads its view only in an app.
private final class StageAlert: UIAlertController {
    override var viewIfLoaded: UIView? { StageWindow.root?.view }

    override func present(_ controller: UIViewController, animated: Bool, completion: (() -> Void)? = nil) {
        XCTFail("UIKit refuses an alert over an alert")
    }
}

/// Keeps the defaults in memory
final class StageDefaults: UserDefaults, @unchecked Sendable {
    static let stage = StageDefaults()
    private let lock = NSLock()
    private var values: [String: Any] = [:]

    override func object(forKey key: String) -> Any? { lock.withLock { values[key] } }
    override func data(forKey key: String) -> Data? { object(forKey: key) as? Data }
    override func set(_ value: Any?, forKey key: String) { lock.withLock { values[key] = value } }

    @objc class func stageStandard() -> UserDefaults { stage }
}

/// Keeps what it is asked to scroll to, as UIKit moves it only in an app
final class StageScroll: UIScrollView {
    var revealed: [CGRect] = []
    /// Whether a finger moves it
    var isHeld = false
    override var isTracking: Bool { isHeld }
    override func scrollRectToVisible(_ rect: CGRect, animated: Bool) { revealed.append(rect) }
}

/// A field that takes the focus without a keyboard
final class StageField: UITextField {
    nonisolated(unsafe) static weak var focused: StageField?
    override var isFirstResponder: Bool { Self.focused === self }
    override func becomeFirstResponder() -> Bool {
        Self.focused = self
        return true
    }
}

/// Puts the stage in the system's place. Call it once, before anything else.
func openStage() {
    replace(UIView.self, #selector(getter: UIView.window), with: UIView.self, #selector(UIView.stageWindow))
    replaceStatic(UIApplication.self, #selector(getter: UIApplication.shared), with: StageApplication.self, #selector(StageApplication.stageShared))
    replaceStatic(UIPasteboard.self, #selector(getter: UIPasteboard.general), with: StagePasteboard.self, #selector(StagePasteboard.stageGeneral))
    replaceStatic(UserDefaults.self, #selector(getter: UserDefaults.standard), with: StageDefaults.self, #selector(StageDefaults.stageStandard))
    replaceStatic(URLSessionConfiguration.self, #selector(getter: URLSessionConfiguration.ephemeral), with: StageNetwork.self, #selector(StageNetwork.stageEphemeral))
}

/// Makes a method of the system's do what one of the stage's does
func replace(_ type: AnyClass, _ original: Selector, with stage: AnyClass, _ replacement: Selector) {
    method_setImplementation(class_getInstanceMethod(type, original)!, method_getImplementation(class_getInstanceMethod(stage, replacement)!))
}

private func replaceStatic(_ type: AnyClass, _ original: Selector, with stage: AnyClass, _ replacement: Selector) {
    replace(object_getClass(type)!, original, with: object_getClass(stage)!, replacement)
}
