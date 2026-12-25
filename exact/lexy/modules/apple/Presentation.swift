// What each `hatch` in the contracts does to its element in UIKit: behavior that Exact has no attribute for, and motion
// that must follow UIKit's own
import LocalLexyHost
import UIKit

@MainActor
final class Presentation {
    private var states: [ObjectIdentifier: [String: String]] = [:]
    /// What must stop when a hatch ends. What a hatch changed in its view stays, because Exact never reuses a view that
    /// had one (Exact LLP 1075.003.000).
    private var cleanup: [ObjectIdentifier: () -> Void] = [:]
    /// The scroll views whose first layout is over. A banner in that layout came with the screen, so it does not fade in.
    private var laidOutScrolls: Set<ObjectIdentifier> = []
    private var loweredIcons: [ObjectIdentifier: UIImage] = [:]
    private let failures = FailureQueue()
    private let activity = ActivityPulse()

    /// Exact calls this once a view has its hatch, when the hatch's data changes, and when it draws a button's face again
    func update(_ name: String, _ view: UIView, _ data: [String: String]) {
        let key = ObjectIdentifier(view)
        let old = states.updateValue(data, forKey: key), isNew = old == nil
        switch name {
        case "root":
            updateRoot(view, data, old)
        case "vertical":
            guard isNew, let scroll = view as? UIScrollView else { return }
            scroll.alwaysBounceVertical = true
            scroll.addGestureRecognizer(RowDrag())
        case "field-group":
            if isNew {
                cleanup[key] = revealWhileEditing(view)
            }
            if let message = data["message"], !message.isEmpty, message != old?["message"] {
                // Let Exact lay out the notice before asking UIKit to scroll to it
                DispatchQueue.main.async { [weak self, weak view] in
                    guard self?.states[key]?["message"] == message, let view, view.window != nil else { return }
                    view.revealForm()
                    UIAccessibility.post(notification: .announcement, argument: message)
                }
            }
        case "login-field":
            guard let field = view as? UITextField else { return }
            if isNew {
                prepare(field)
            }
            if (isNew && data["open"] == "true") || (data["refresh"] == "true" && old?["refresh"] != "true") {
                DispatchQueue.main.async { [weak self, weak field] in
                    guard self?.states[key] == data, let field, field.window != nil else { return }
                    field.becomeFirstResponder()
                }
            }
        case "vehicle-image":
            guard let image = view as? UIImageView, data != old else { return }
            cleanup.removeValue(forKey: key)?()
            if data["still"] != "true" {
                cleanup[key] = fadeInFirstImage(of: image)
            }
        case "sheet-fill":
            // UIKit resizes a sheet's content through every height of a detent change, even an interrupted one
            if data["sheet"] != "false" {
                view.autoresizingMask = .flexibleHeight
            }
        case "sheet-footer":
            view.autoresizingMask = .flexibleTopMargin
        case "normal-tint":
            // Keep the tint that UIKit takes out of what is behind an alert or a popover
            view.tintAdjustmentMode = .normal
        case "list-row":
            guard isNew, let row = view as? UIControl else { return }
            // Exact lays out the row's content. UIKit draws the background behind it and its highlight, which a scroll
            // cancels.
            let cell = UICollectionViewListCell()
            cell.frame = row.bounds
            cell.autoresizingMask = [.flexibleWidth, .flexibleHeight]
            cell.layer.zPosition = -1
            cell.backgroundConfiguration = .listGroupedCell()
            cell.isUserInteractionEnabled = false
            cell.accessibilityElementsHidden = true
            row.insertSubview(cell, at: 0)
            row.onHighlight { cell.isHighlighted = $0 }
        case "disclosure-label":
            guard isNew, let row = view as? UIControl else { return }
            row.onHighlight { [weak row] isHighlighted in
                // Turn back from the opacity on screen, so that a tap never flashes the whole held state
                UIView.animate(withDuration: 0.2, delay: 0, options: [.allowUserInteraction, .beginFromCurrentState]) {
                    row?.alpha = isHighlighted ? 0.6 : 1
                }
            }
        case "icon-offset":
            guard let button = view as? UIButton, var face = button.configuration, let icon = face.image,
                  icon !== loweredIcons[key] else { return }
            // Draw the icon a point lower, level with its label. A button places an image by its alignment rectangle.
            let insets = icon.alignmentRectInsets
            let lowered = icon.withAlignmentRectInsets(
                UIEdgeInsets(top: insets.top - 1, left: insets.left, bottom: insets.bottom + 1, right: insets.right)
            )
            loweredIcons[key] = lowered
            face.image = lowered
            button.configuration = face
        case "pulse", "body-glide", "reflow":
            let pulse = data["pulse"] ?? ""
            activity.set(view.layer, minimum: pulse.isEmpty ? nil : pulse == "climateWriting" ? 0.6 : 0.4)
        case "banner":
            guard isNew, view.isOnscreen else { return }
            if let scroll = view.enclosingScroll, !laidOutScrolls.contains(ObjectIdentifier(scroll)) { return }
            let fade = CABasicAnimation(keyPath: "opacity")
            fade.fromValue = 0
            fade.duration = data["still"] == "true" ? 0.2 : 0.25
            fade.timingFunction = CAMediaTimingFunction(name: .easeOut)
            view.layer.add(fade, forKey: "lexy.enter")
        case "chevron":
            guard old != data else { return }
            let path = "transform.rotation.z", angle = data["open"] == "true" ? Double.pi / 2 : 0
            let turn = CABasicAnimation(keyPath: path)
            // Turn on from the angle on screen, as a second tap can come before the first turn is over
            let shown = view.layer.presentation()?.value(forKeyPath: path) as? Double ?? .pi / 2 - angle
            turn.fromValue = isNew || UIAccessibility.isReduceMotionEnabled ? angle : shown
            turn.toValue = angle
            turn.isRemovedOnCompletion = false
            turn.fillMode = .forwards
            animateDisclosure(turn, on: view.layer, key: "lexy.turn")
        case "copy-menu":
            guard old != data else { return }
            cleanup.removeValue(forKey: key)?()
            if data["copyable"] == "true" {
                cleanup[key] = addCopyMenu(to: view, report: data["report"] ?? "")
            }
        default:
            break
        }
    }

    /// Exact calls this after it places a view, with the frame that the view had before, or zero the first time
    func frame(_ name: String, _ view: UIView, _ previous: CGRect) {
        if name == "vertical" {
            laidOutScrolls.insert(ObjectIdentifier(view))
            return
        }
        // UIKit already animates a new width, and any view placed inside its animation
        guard previous.width > 0, previous.width == view.frame.width, view.isOnscreen,
              UIView.inheritedAnimationDuration == 0, !view.layer.hasSystemMotion,
              !UIAccessibility.isReduceMotionEnabled else { return }
        let hasMoved = previous.minY != view.frame.minY
        switch name {
        case "body-glide" where hasMoved && states[ObjectIdentifier(view)]?["still"] != "true":
            glide(view, from: previous)
        case "reflow" where hasMoved, "disclosure" where previous.height != view.frame.height:
            resize(view, from: previous, withHeight: name == "disclosure")
        default:
            break
        }
    }

    func end(_ name: String, _ view: UIView) {
        // A new view can have the address of this one, and so its identifier
        let key = ObjectIdentifier(view)
        states[key] = nil
        loweredIcons[key] = nil
        laidOutScrolls.remove(key)
        cleanup.removeValue(forKey: key)?()
        activity.remove(view.layer)
        if name == "root" {
            failures.clear()
        }
    }

    // MARK: - The app

    private func updateRoot(_ view: UIView, _ data: [String: String], _ old: [String: String]?) {
        if let previous = old?["session"], let session = data["session"], session != previous, !session.isEmpty, !previous.isEmpty {
            crossfade(view)
        }
        if let screen = data["screen"], screen != old?["screen"] {
            RouteClock.shared.screenChanged(screen)
        }
        if let serial = data["serial"], serial != "0", serial != old?["serial"], let title = data["title"], let message = data["message"] {
            failures.append(title, message, over: view)
        }
    }

    /// Fades from the sign-in to the vehicle, or back, with the bars and everything else at once
    private func crossfade(_ view: UIView) {
        guard !UIAccessibility.isReduceMotionEnabled, let window = view.window,
              window.windowScene?.activationState == .foregroundActive,
              let root = window.rootViewController?.viewIfLoaded else { return }
        // Exact keeps UIKit from animating the revision that it applies, but not Core Animation
        let transition = CATransition()
        transition.type = .fade
        transition.duration = CATransaction.animationDuration()
        root.layer.add(transition, forKey: "lexy.session")
    }

    // MARK: - Forms

    /// Scrolls the whole group into view, its button included, whenever the keyboard shows for one of its fields
    private func revealWhileEditing(_ group: UIView) -> () -> Void {
        let center = NotificationCenter.default
        let observers = [
            UIResponder.keyboardWillShowNotification, UIResponder.keyboardDidShowNotification,
            UITextField.textDidBeginEditingNotification, UITextView.textDidBeginEditingNotification,
        ].map { name in
            center.addObserver(forName: name, object: nil, queue: .main) { [weak group] _ in
                // Let the scroll view take the keyboard's inset first
                DispatchQueue.main.async {
                    if let group, group.hasActiveInput {
                        group.revealForm()
                    }
                }
            }
        }
        return { observers.forEach(center.removeObserver) }
    }

    private func prepare(_ field: UITextField) {
        if field.returnKeyType == .next {
            field.addAction(UIAction { [weak field] _ in
                field?.enclosingScroll?.textField(for: .password)?.becomeFirstResponder()
            }, for: .editingDidEndOnExit)
        }
        field.enablesReturnKeyAutomatically = true
        // Remove the bar of editing buttons above the keyboard
        field.inputAssistantItem.leadingBarButtonGroups = []
        field.inputAssistantItem.trailingBarButtonGroups = []
        // Inset the text but not the field, whose whole width takes touches
        let inset = CGRect(x: 0, y: 0, width: 16, height: 1)
        field.leftView = UIView(frame: inset)
        field.rightView = UIView(frame: inset)
        field.leftViewMode = .always
        field.rightViewMode = .always
    }

    // MARK: - Motion

    /// Fades in an image that arrives once its view is on screen
    private func fadeInFirstImage(of view: UIImageView) -> () -> Void {
        var wasEmpty = view.layer.contents == nil
        let observation = view.layer.observe(\.contents) { [weak view] layer, _ in
            MainActor.assumeIsolated {
                let isEmpty = layer.contents == nil
                defer { wasEmpty = isEmpty }
                if isEmpty {
                    layer.removeAnimation(forKey: "lexy.firstImage")
                } else if wasEmpty, view?.window != nil {
                    let fade = CABasicAnimation(keyPath: "opacity")
                    fade.fromValue = 0
                    fade.timingFunction = CAMediaTimingFunction(name: .easeOut)
                    layer.add(fade, forKey: "lexy.firstImage")
                }
            }
        }
        return { [weak view] in
            observation.invalidate()
            view?.layer.removeAnimation(forKey: "lexy.firstImage")
        }
    }

    /// Moves what a banner pushes away, or lets back, on a spring
    private func glide(_ view: UIView, from previous: CGRect) {
        let layer = view.layer, key = "lexy.glide"
        let top = shownFrame(of: layer, during: key)?.minY ?? previous.minY
        let glide = CASpringAnimation(keyPath: "position.y")
        glide.stiffness = 200
        glide.damping = 28
        glide.duration = glide.settlingDuration
        glide.fromValue = top + view.frame.height * layer.anchorPoint.y
        glide.toValue = layer.position.y
        glide.preferredFrameRateRange = Self.motionRate
        layer.add(glide, forKey: key)
    }

    /// Opens or closes a disclosure, or moves what it pushes away, in step with it
    private func resize(_ view: UIView, from previous: CGRect, withHeight: Bool) {
        let layer = view.layer, key = "lexy.detail"
        let from = shownFrame(of: layer, during: key) ?? previous
        let position = CABasicAnimation(keyPath: "position.y")
        position.fromValue = from.minY + from.height * layer.anchorPoint.y
        position.toValue = layer.position.y
        let animation: CAAnimation
        if withHeight {
            let height = CABasicAnimation(keyPath: "bounds.size.height")
            height.fromValue = from.height
            height.toValue = layer.bounds.height
            let group = CAAnimationGroup()
            group.animations = [height, position]
            animation = group
            followScrollClamp(of: view)
        } else {
            animation = position
        }
        animateDisclosure(animation, on: layer, key: key)
    }

    /// Animates a scroll view's clamped offset in step when a collapsing disclosure shrinks its content size
    private func followScrollClamp(of view: UIView) {
        guard let scroll = view.enclosingScroll, !scroll.isTracking, !scroll.isDecelerating,
              let shownY = scroll.layer.presentation()?.bounds.origin.y,
              abs(shownY - scroll.contentOffset.y) > 0.5 else { return }
        let target = scroll.contentOffset
        UIView.performWithoutAnimation {
            scroll.contentOffset.y = shownY
            scroll.layoutIfNeeded()
        }
        UIView.animate(withDuration: Self.disclosureDuration, delay: 0, options: [.curveEaseInOut, .allowUserInteraction, .beginFromCurrentState]) {
            scroll.contentOffset = target
            scroll.layoutIfNeeded()
        }
    }

    /// Where an animation has a layer now, to go on from there when it is interrupted
    private func shownFrame(of layer: CALayer, during key: String) -> CGRect? {
        layer.animation(forKey: key) != nil ? layer.presentation()?.frame : nil
    }

    private static let disclosureDuration: TimeInterval = 0.3
    private static let motionRate = CAFrameRateRange(minimum: 80, maximum: 120, preferred: 120)

    private func animateDisclosure(_ animation: CAAnimation, on layer: CALayer, key: String) {
        animation.duration = Self.disclosureDuration
        animation.timingFunction = CATransaction.animationTimingFunction() ?? CAMediaTimingFunction(name: .easeInEaseOut)
        animation.preferredFrameRateRange = Self.motionRate
        layer.add(animation, forKey: key)
    }

    // MARK: - Copying

    private func addCopyMenu(to view: UIView, report: String) -> () -> Void {
        let menu = CopyMenu(), wasInteractive = view.isUserInteractionEnabled
        menu.report = report
        view.isUserInteractionEnabled = true
        view.addInteraction(menu.interaction)
        view.addGestureRecognizer(menu.press)
        return { [weak view] in
            view?.removeGestureRecognizer(menu.press)
            view?.removeInteraction(menu.interaction)
            view?.isUserInteractionEnabled = wasInteractive
        }
    }
}

/// Offers to copy a view's `report`, or else its words, after a long press
@MainActor
final class CopyMenu: NSObject, @MainActor UIEditMenuInteractionDelegate {
    var report = ""
    lazy var interaction = UIEditMenuInteraction(delegate: self)
    lazy var press = UILongPressGestureRecognizer(target: self, action: #selector(show))

    @objc private func show(_ gesture: UILongPressGestureRecognizer) {
        guard gesture.state == .began, let view = interaction.view else { return }
        interaction.presentEditMenu(with: UIEditMenuConfiguration(identifier: nil, sourcePoint: gesture.location(in: view)))
    }

    func editMenuInteraction(_ interaction: UIEditMenuInteraction, menuFor configuration: UIEditMenuConfiguration,
                             suggestedActions: [UIMenuElement]) -> UIMenu? {
        guard let view = interaction.view else { return nil }
        let text = report.isEmpty ? words(view).joined(separator: "\n") : report
        guard !text.isEmpty else { return nil }
        return UIMenu(children: [UIAction(title: "Copy", image: UIImage(systemName: "doc.on.doc")) { _ in
            UIPasteboard.general.string = text
        }])
    }

    private func words(_ view: UIView) -> [String] {
        guard !view.isHidden else { return [] }
        if let label = view as? UILabel, let text = label.text { return [text] }
        let children = view.subviews.flatMap { words($0) }
        if children.isEmpty, let text = view.accessibilityLabel { return [text] }
        return children
    }
}

/// Takes a sideways drag that starts on a row. A scroll view that only scrolls vertically leaves it to the row, which
/// would take the end of the drag for a tap.
private final class RowDrag: UIPanGestureRecognizer, UIGestureRecognizerDelegate {
    init() {
        super.init(target: nil, action: nil)
        delegate = self
    }

    func gestureRecognizer(_ recognizer: UIGestureRecognizer, shouldReceive touch: UITouch) -> Bool {
        touch.view is SceneControl
    }

    func gestureRecognizerShouldBegin(_ recognizer: UIGestureRecognizer) -> Bool {
        let velocity = velocity(in: view)
        return abs(velocity.x) > abs(velocity.y)
    }

    func gestureRecognizer(_ recognizer: UIGestureRecognizer,
                           shouldRecognizeSimultaneouslyWith other: UIGestureRecognizer) -> Bool {
        true
    }
}

/// Shows failures as alerts, one after another. A failure can arrive while another alert is up, whose action and dismissal
/// have to finish first.
@MainActor
private final class FailureQueue {
    private weak var anchor: UIView?
    private var pending: [(title: String, message: String)] = []
    private var isScheduled = false

    func append(_ title: String, _ message: String, over view: UIView) {
        anchor = view
        pending.append((title, message))
        schedule()
    }

    func clear() {
        anchor = nil
        pending.removeAll()
    }

    private func schedule() {
        guard !isScheduled, !pending.isEmpty else { return }
        isScheduled = true
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.1) { [weak self] in
            self?.presentNext()
        }
    }

    private func presentNext() {
        isScheduled = false
        guard var presenter = anchor?.window?.rootViewController, let (title, message) = pending.first else { return }
        while let presented = presenter.presentedViewController {
            presenter = presented
        }
        guard !(presenter is UIAlertController), !presenter.isBeingDismissed,
              presenter.transitionCoordinator == nil, presenter.viewIfLoaded?.window != nil else {
            schedule()
            return
        }
        pending.removeFirst()
        let alert = UIAlertController(title: title, message: message, preferredStyle: .alert)
        alert.addAction(UIAlertAction(title: "OK", style: .default) { [weak self] _ in self?.schedule() })
        presenter.present(alert, animated: true)
    }
}

private extension UIControl {
    func onHighlight(_ update: @escaping (Bool) -> Void) {
        addAction(UIAction { _ in update(true) }, for: [.touchDown, .touchDragEnter])
        addAction(UIAction { _ in update(false) }, for: [.touchCancel, .touchUpInside, .touchUpOutside, .touchDragExit])
    }
}

extension UIView {
    var owner: UIViewController? {
        sequence(first: self as UIResponder, next: { $0.next }).first { $0 is UIViewController } as? UIViewController
    }
}

private extension UIView {
    /// Whether the view's tab is selected and its scene in the foreground, even under Control Center or an alert of the
    /// system's. What happens elsewhere settles without motion.
    var isOnscreen: Bool {
        guard let state = window?.windowScene?.activationState else { return false }
        return state == .foregroundActive || state == .foregroundInactive
    }

    var enclosingScroll: UIScrollView? {
        sequence(first: self, next: { $0.superview }).dropFirst().first { $0 is UIScrollView } as? UIScrollView
    }

    var hasActiveInput: Bool {
        (isFirstResponder && (self is UITextField || self is UITextView)) || subviews.contains(where: \.hasActiveInput)
    }

    func textField(for content: UITextContentType) -> UITextField? {
        if let field = self as? UITextField, field.textContentType == content { return field }
        return subviews.lazy.compactMap { $0.textField(for: content) }.first
    }

    func revealForm() {
        guard let scroll = enclosingScroll, !scroll.isTracking, !scroll.isDecelerating else { return }
        let area = convert(bounds, to: scroll).insetBy(dx: 0, dy: -12)
        scroll.scrollRectToVisible(area, animated: !UIAccessibility.isReduceMotionEnabled)
    }
}

private extension CALayer {
    /// UIKit names its animations by key path, and numbers those that overlap
    var hasSystemMotion: Bool {
        animationKeys()?.contains {
            $0.hasPrefix("position") || $0.hasPrefix("bounds.size") || $0.hasPrefix("exact.fold")
        } ?? false
    }
}
