import UIKit

@MainActor
final class Presentation {
    private var states: [ObjectIdentifier: [String: String]] = [:]
    private var cleanup: [ObjectIdentifier: () -> Void] = [:]
    private let failures = FailureQueue()
    private let activity = ActivityPulse()
    private let context: ExactModuleContext
    private var dates: [ObjectIdentifier: RelativeText] = [:]

    init(context: ExactModuleContext) {
        self.context = context
    }

    func update(_ name: String, _ view: UIView, _ data: [String: String]) {
        let key = ObjectIdentifier(view)
        let old = states.updateValue(data, forKey: key)
        switch name {
        case "route-clock":
            // Exact suppresses implicit UIKit animations while applying a revision.
            // Fade the whole root, bars included, in that same Core Animation transaction.
            if let previous = old?["session"], !previous.isEmpty,
               let session = data["session"], !session.isEmpty, session != previous,
               !UIAccessibility.isReduceMotionEnabled,
               let window = view.window, window.windowScene?.activationState == .foregroundActive,
               let root = window.rootViewController?.viewIfLoaded {
                let transition = CATransition()
                transition.type = .fade
                transition.duration = CATransaction.animationDuration()
                root.layer.add(transition, forKey: "lexy.session")
            }
            if let screen = data["screen"], screen != old?["screen"] {
                RouteClock.shared.screenChanged(screen)
            }
            if let serial = data["serial"], serial != "0", serial != old?["serial"],
               let title = data["title"], let message = data["message"] {
                failures.append(view, title, message)
            }
        case "headline":
            if let label = view as? UILabel {
                label.accessibilityTraits.insert(.header)
            }
        case "field-group":
            if let message = data["message"], !message.isEmpty, message != old?["message"] {
                // Let Exact finish laying out the notice before asking UIKit to reveal it
                DispatchQueue.main.async { [weak self, weak view] in
                    guard self?.states[key]?["message"] == message, let view, view.window != nil else { return }
                    view.revealForm()
                    UIAccessibility.post(notification: .announcement, argument: message)
                }
            }
            guard old == nil else { return }
            let reveal: @Sendable (Notification) -> Void = { [weak view] _ in
                MainActor.assumeIsolated {
                    guard let view, view.activeTextInput() != nil else { return }
                    DispatchQueue.main.async { [weak view] in
                        guard let view, view.activeTextInput() != nil else { return }
                        view.revealForm()
                    }
                }
            }
            let center = NotificationCenter.default
            let observers = [
                center.addObserver(forName: UIResponder.keyboardWillShowNotification, object: nil, queue: .main, using: reveal),
                center.addObserver(forName: UIResponder.keyboardDidShowNotification, object: nil, queue: .main, using: reveal),
                center.addObserver(forName: UITextField.textDidBeginEditingNotification, object: nil, queue: .main, using: reveal),
                center.addObserver(forName: UITextView.textDidBeginEditingNotification, object: nil, queue: .main, using: reveal),
            ]
            cleanup[key] = { observers.forEach { center.removeObserver($0) } }
        case "relative":
            if #available(iOS 17, *), old == nil {
                // Exact attaches the title after creating the button. Read it at the time of the accessibility query.
                view.accessibilityLabelBlock = { [weak view] in
                    let label = view as? UILabel ?? view?.subviews.first { $0 is UILabel } as? UILabel
                    return label?.text
                }
                cleanup[key] = { [weak view] in view?.accessibilityLabelBlock = nil }
            }
            guard view is UILabel else { return }
            if data != old {
                dates[key] = RelativeText(view, data, context)
            }
            dates[key]?.refresh()
        case "vertical", "form-scroll":
            guard let scroll = view as? UIScrollView else { return }
            guard old == nil else { return }
            // The skeleton compiles Swift for iOS 16 before exact.mjs applies Lexy’s minimum.
            guard #available(iOS 26, *) else { preconditionFailure("Lexy requires iOS 26.") }
            let edges = data["screen"] == "status" ? [scroll.topEdgeEffect, scroll.bottomEdgeEffect] : []
            let styles = edges.map { $0.style }
            let bounce = scroll.alwaysBounceVertical
            scroll.alwaysBounceVertical = true
            // Remove the form override once the Exact pin applies keyboardDismissMode (1bc0fe227)
            let dismissal = scroll.keyboardDismissMode
            if name == "form-scroll" { scroll.keyboardDismissMode = .interactive }
            // A drag that starts and ends inside a full-width row can otherwise
            // reach touchUpInside when the scroll view only scrolls vertically.
            let rows = RowDrag()
            scroll.addGestureRecognizer(rows.gesture)
            for edge in edges { edge.style = .soft }
            cleanup[key] = { [weak scroll] in
                scroll?.alwaysBounceVertical = bounce
                if name == "form-scroll" { scroll?.keyboardDismissMode = dismissal }
                rows.gesture.view?.removeGestureRecognizer(rows.gesture)
                for (edge, style) in zip(edges, styles) { edge.style = style }
            }
        case "vehicle-image":
            guard let image = view as? SceneImageView, data != old else { return }
            // Only fade an image that arrives after the dashboard appears
            if data["still"] == "true" {
                image.firstImageAnimation = nil
            } else {
                let fade = CABasicAnimation(keyPath: "opacity")
                fade.fromValue = 0
                fade.timingFunction = CAMediaTimingFunction(name: .easeOut)
                image.firstImageAnimation = fade
            }
            cleanup[key] = { [weak image] in image?.firstImageAnimation = nil }
        case "temperature":
            guard old == nil, let slider = view as? UISlider else { return }
            // A cancelled drag ends at the last input, just like lifting a finger.
            let finish = UIAction { [weak slider] _ in
                slider?.sendActions(for: .valueChanged)
                slider?.sendActions(for: .touchUpInside)
            }
            slider.addAction(finish, for: .touchCancel)
            cleanup[key] = { [weak slider] in slider?.removeAction(finish, for: .touchCancel) }
        case "focus-field", "login-field":
            guard let field = view as? UITextField else { return }
            let opening = old == nil && (name == "focus-field" || data["open"] == "true")
            if opening || (data["refresh"] == "true" && old?["refresh"] != "true") {
                DispatchQueue.main.async { [weak self, weak field] in
                    guard self?.states[key] == data, let field, field.window != nil else { return }
                    field.becomeFirstResponder()
                }
            }
            guard old == nil, name == "login-field" else { return }
            let next = UIAction { [weak field] _ in
                field?.enclosingScroll?.formField(where: { $0.textContentType == .password })?.becomeFirstResponder()
            }
            if field.returnKeyType == .next {
                field.addAction(next, for: .editingDidEndOnExit)
            }
            let automatic = field.enablesReturnKeyAutomatically
            field.enablesReturnKeyAutomatically = true
            let item = field.inputAssistantItem
            let leading = item.leadingBarButtonGroups
            let trailing = item.trailingBarButtonGroups
            item.leadingBarButtonGroups = []
            item.trailingBarButtonGroups = []
            let left = field.leftView, right = field.rightView
            let leftMode = field.leftViewMode, rightMode = field.rightViewMode
            let inset = CGRect(x: 0, y: 0, width: 16, height: 1)
            field.leftView = UIView(frame: inset)
            field.rightView = UIView(frame: inset)
            field.leftViewMode = .always
            field.rightViewMode = .always
            cleanup[key] = { [weak item, weak field] in
                field?.removeAction(next, for: .editingDidEndOnExit)
                field?.enablesReturnKeyAutomatically = automatic
                field?.leftView = left
                field?.rightView = right
                field?.leftViewMode = leftMode
                field?.rightViewMode = rightMode
                item?.leadingBarButtonGroups = leading
                item?.trailingBarButtonGroups = trailing
            }
        case "disclosure", "clipped":
            if old == nil {
                let clips = view.clipsToBounds
                cleanup[key] = { [weak view] in view?.clipsToBounds = clips }
            }
            view.clipsToBounds = true
        case "list-row":
            guard old == nil, let row = view as? UIControl else { return }
            // Exact lays out the row content. UIKit owns the highlighted background
            // and its transition, including cancellation when the scroll view takes over.
            let cell = UICollectionViewListCell()
            cell.frame = row.bounds
            cell.autoresizingMask = [.flexibleWidth, .flexibleHeight]
            cell.layer.zPosition = -1
            cell.backgroundConfiguration = .listGroupedCell()
            cell.isUserInteractionEnabled = false
            cell.accessibilityElementsHidden = true
            row.insertSubview(cell, at: 0)
            let stop = row.trackHighlight { cell.isHighlighted = $0 }
            cleanup[key] = {
                stop()
                cell.removeFromSuperview()
            }
        case "disclosure-label":
            guard old == nil, let row = view as? UIControl else { return }
            cleanup[key] = row.trackHighlight { [weak row] highlighted in
                guard let row else { return }
                // Reverse from the visible opacity on release so a tap never flashes the full held state
                UIView.animate(withDuration: 0.2, delay: 0, options: [.allowUserInteraction, .beginFromCurrentState]) {
                    row.alpha = highlighted ? 0.6 : 1
                }
            }
        case "sheet-fill", "sheet-footer":
            // UIKit owns every intermediate height, including an interrupted detent change.
            guard old == nil, data["screen"] == nil || ["map", "feedback", "specsFeedback"].contains(data["screen"] ?? "") else { return }
            let mask = view.autoresizingMask
            view.autoresizingMask = name == "sheet-footer" ? .flexibleTopMargin : .flexibleHeight
            cleanup[key] = { [weak view] in view?.autoresizingMask = mask }
        case "normal-tint":
            if old == nil {
                let mode = view.tintAdjustmentMode
                cleanup[key] = { [weak view] in view?.tintAdjustmentMode = mode }
            }
            view.tintAdjustmentMode = .normal
        case "small", "command-icon":
            guard let button = view as? UIButton, var configuration = button.configuration,
                  let glyph = data["glyph"] else { return }
            if old == nil {
                let original = configuration
                let alignment = button.contentHorizontalAlignment
                let handler = button.configurationUpdateHandler
                let selected = button.isSelected
                cleanup[key] = { [weak button] in
                    button?.configurationUpdateHandler = handler
                    button?.isSelected = selected
                    button?.contentHorizontalAlignment = alignment
                    button?.configuration = original
                }
            }
            let size = Double(data["points"] ?? "") ?? 15
            configuration.image = UIImage(systemName: glyph, withConfiguration: UIImage.SymbolConfiguration(pointSize: size))
            configuration.imagePadding = 6
            if name == "small" {
                configuration.buttonSize = .small
                // Move the symbol and title together inside the full-width hit target
                if let alignment = data["alignment"] {
                    button.contentHorizontalAlignment = alignment == "leading" ? .leading : .center
                }
                if let selected = data["selected"] {
                    button.isSelected = selected == "true"
                    configuration.baseForegroundColor = button.isSelected ? nil : .secondaryLabel
                    if configuration.imageColorTransformer == nil {
                        // Preserve the selection hue with the opacity UIKit supplies for each disabled part
                        let color = UIConfigurationColorTransformer { [weak button] incoming in
                            guard let button, button.isSelected, !button.isEnabled else { return incoming }
                            return button.tintColor.withAlphaComponent(incoming.cgColor.alpha)
                        }
                        configuration.imageColorTransformer = color
                        configuration.background.backgroundColorTransformer = color
                        let title = configuration.titleTextAttributesTransformer
                        configuration.titleTextAttributesTransformer = .init { incoming in
                            var attributes = title?(incoming) ?? incoming
                            if let foreground: UIColor = incoming.foregroundColor {
                                attributes.foregroundColor = color(foreground)
                            }
                            return attributes
                        }
                    }
                } else if data["ink"] == "accent" {
                    // Glass applies the title color to template images. Use UIKit’s adjusted tint for the symbol.
                    let symbol = configuration.image
                    var tint = button.tintColor
                    configuration.image = symbol?.withTintColor(button.tintColor, renderingMode: .alwaysOriginal)
                    button.configurationUpdateHandler = { button in
                        guard tint != button.tintColor || button.configuration?.image == nil else { return }
                        tint = button.tintColor
                        button.configuration?.image = symbol?.withTintColor(button.tintColor, renderingMode: .alwaysOriginal)
                    }
                    configuration.imagePadding = 8
                }
            } else {
                configuration.imagePlacement = .top
                configuration.contentInsets = .init(top: 4, leading: 4, bottom: 4, trailing: 4)
                configuration.imageColorTransformer = UIConfigurationColorTransformer { [weak button] foreground in
                    guard let button, button.isHighlighted else { return .tintColor }
                    return button.tintColor.withAlphaComponent(foreground.cgColor.alpha)
                }
            }
            button.configuration = configuration
        case "presentation", "body-glide", "reflow":
            let pulse = data["pulse"] ?? ""
            let minimum: Float? = pulse.isEmpty ? nil : (pulse == "climateWriting" ? 0.6 : 0.4)
            activity.set(view.layer, minimum: minimum)
        case "banner":
            guard old == nil else { return }
            let fade = CABasicAnimation(keyPath: "opacity")
            fade.fromValue = 0
            fade.duration = data["still"] == "true" ? 0.2 : 0.25
            fade.timingFunction = CAMediaTimingFunction(name: .easeOut)
            view.layer.add(fade, forKey: "lexy.enter")
        case "chevron":
            guard old != data else { return }
            let open = data["open"] == "true"
            let turn = CABasicAnimation(keyPath: "transform.rotation.z")
            let angle = open ? Double.pi / 2 : 0
            turn.fromValue = old == nil || UIAccessibility.isReduceMotionEnabled ? angle :
                (view.layer.presentation()?.value(forKeyPath: "transform.rotation.z") as? Double ?? (open ? 0 : Double.pi / 2))
            turn.toValue = angle
            turn.isRemovedOnCompletion = false
            turn.fillMode = .forwards
            animateDisclosure(turn, on: view.layer, key: "lexy.turn")
        case "selection":
            guard old != data else { return }
            cleanup.removeValue(forKey: key)?()
            if data["copyable"] == "true" {
                let menu = CopyMenu()
                menu.report = data["report"] ?? ""
                let enabled = view.isUserInteractionEnabled
                view.isUserInteractionEnabled = true
                view.addInteraction(menu.interaction)
                view.addGestureRecognizer(menu.press)
                cleanup[key] = { [weak view] in
                    view?.removeGestureRecognizer(menu.press)
                    view?.removeInteraction(menu.interaction)
                    view?.isUserInteractionEnabled = enabled
                }
            }
        default: break
        }
    }

    private func animateDisclosure(_ animation: CAAnimation, on layer: CALayer, key: String) {
        let duration = UIView.inheritedAnimationDuration
        animation.duration = duration > 0 ? duration : 0.3
        animation.timingFunction = CATransaction.animationTimingFunction() ?? CAMediaTimingFunction(name: .easeInEaseOut)
        layer.add(animation, forKey: key)
    }

    func frame(_ name: String, _ view: UIView, _ previous: CGRect) {
        guard previous.width > 0, previous.width == view.frame.width,
              !UIAccessibility.isReduceMotionEnabled else { return }
        let layer = view.layer
        if name == "body-glide", previous.minY != view.frame.minY,
           states[ObjectIdentifier(view)]?["still"] != "true" {
            let glide = CASpringAnimation(keyPath: "position.y")
            glide.stiffness = 200
            glide.damping = 28
            glide.duration = glide.settlingDuration
            glide.fromValue = (layer.presentation()?.frame.minY ?? previous.minY) + view.frame.height * layer.anchorPoint.y
            layer.add(glide, forKey: "lexy.glide")
        } else if (name == "disclosure" && previous.height != view.frame.height)
                    || (name == "reflow" && previous.minY != view.frame.minY) {
            let from = layer.presentation()?.frame ?? previous
            let height = CABasicAnimation(keyPath: "bounds.size.height")
            height.fromValue = from.height
            let position = CABasicAnimation(keyPath: "position.y")
            position.fromValue = from.minY + from.height * layer.anchorPoint.y
            let group = CAAnimationGroup()
            group.animations = name == "disclosure" ? [height, position] : [position]
            animateDisclosure(group, on: layer, key: "lexy.detail")
        }
    }

    func end(_ name: String, _ view: UIView) {
        let key = ObjectIdentifier(view)
        if let pulse = states.removeValue(forKey: key)?["pulse"], !pulse.isEmpty {
            activity.remove(view.layer)
        }
        dates[key] = nil
        cleanup.removeValue(forKey: key)?()
        if name == "route-clock" { failures.clear() }
        if name == "banner", view.window != nil, let parent = view.superview,
           let copy = view.snapshotView(afterScreenUpdates: false) {
            copy.frame = view.layer.presentation()?.frame ?? view.frame
            copy.isUserInteractionEnabled = false
            copy.accessibilityElementsHidden = true
            parent.insertSubview(copy, belowSubview: view)
            UIView.animate(withDuration: 0.25, delay: 0, options: .curveEaseIn) {
                copy.alpha = 0
            } completion: { _ in copy.removeFromSuperview() }
        }
        for key in view.layer.animationKeys() ?? [] where key.hasPrefix("lexy.") {
            view.layer.removeAnimation(forKey: key)
        }
    }
}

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

@MainActor
private final class RelativeText {
    private weak var view: UIView?
    private let context: ExactModuleContext
    private let date: Date?
    private let phrase: String
    private var tick: ExactTicket?

    init(_ view: UIView, _ data: [String: String], _ context: ExactModuleContext) {
        self.view = view
        self.context = context
        let ms = Double(data["stamp"] ?? "") ?? 0
        date = ms > 0 ? Date(timeIntervalSince1970: ms / 1000) : nil
        phrase = data["phrase"] ?? ""
    }

    func refresh() {
        guard let view else { return }
        let now = Date()
        let formatter = RelativeDateTimeFormatter()
        formatter.unitsStyle = .short
        formatter.dateTimeStyle = .named
        let relative = date.map { formatter.localizedString(fromTimeInterval: ($0.timeIntervalSince(now) / 60).rounded(.towardZero) * 60) } ?? "unknown"
        let text = "\(phrase) \(relative)" + (phrase.hasPrefix("Location") ? "" : ".")
        (view as? UILabel)?.text = text
        guard let date, tick == nil else { return }
        let elapsed = max(0, now.timeIntervalSince(date))
        tick = context.after(1000 * (60 - elapsed.truncatingRemainder(dividingBy: 60))) { [weak self] in
            self?.tick = nil
            self?.refresh()
        }
    }
}

private extension UIControl {
    func trackHighlight(_ update: @escaping (Bool) -> Void) -> () -> Void {
        let down = UIAction { _ in update(true) }
        let up = UIAction { _ in update(false) }
        let inside: UIControl.Event = [.touchDown, .touchDragEnter]
        let outside: UIControl.Event = [.touchCancel, .touchUpInside, .touchUpOutside, .touchDragExit]
        addAction(down, for: inside)
        addAction(up, for: outside)
        return { [weak self] in
            self?.removeAction(down, for: inside)
            self?.removeAction(up, for: outside)
        }
    }
}

@MainActor
private final class RowDrag: NSObject, UIGestureRecognizerDelegate {
    lazy var gesture: UIPanGestureRecognizer = {
        let pan = UIPanGestureRecognizer()
        pan.delegate = self
        return pan
    }()

    func gestureRecognizer(_ recognizer: UIGestureRecognizer, shouldReceive touch: UITouch) -> Bool {
        touch.view is SceneControl
    }

    func gestureRecognizerShouldBegin(_ recognizer: UIGestureRecognizer) -> Bool {
        let velocity = gesture.velocity(in: gesture.view)
        return abs(velocity.x) > abs(velocity.y)
    }

    func gestureRecognizer(_ recognizer: UIGestureRecognizer,
                           shouldRecognizeSimultaneouslyWith other: UIGestureRecognizer) -> Bool {
        true
    }
}

private extension UIView {
    var owner: UIViewController? {
        sequence(first: self as UIResponder, next: { $0.next }).first { $0 is UIViewController } as? UIViewController
    }

    func formField(where matches: (UITextField) -> Bool) -> UITextField? {
        if let field = self as? UITextField, matches(field) { return field }
        for child in subviews {
            if let field = child.formField(where: matches) { return field }
        }
        return nil
    }

    func activeTextInput() -> UIView? {
        if (self is UITextField || self is UITextView), isFirstResponder { return self }
        for child in subviews {
            if let input = child.activeTextInput() { return input }
        }
        return nil
    }

    func revealForm() {
        guard let scroll = enclosingScroll, !scroll.isTracking, !scroll.isDecelerating else { return }
        let section = convert(bounds, to: scroll)
        scroll.scrollRectToVisible(section.insetBy(dx: 0, dy: -12), animated: !UIAccessibility.isReduceMotionEnabled)
    }

    var enclosingScroll: UIScrollView? {
        sequence(first: superview, next: { $0?.superview }).compactMap { $0 }.first { $0 is UIScrollView } as? UIScrollView
    }
}

// Leave a confirmation in charge until its action and dismissal have both finished.
// A failed request can arrive while another alert owns the presentation.
@MainActor
private final class FailureQueue {
    private weak var anchor: UIView?
    private var pending: [(String, String)] = []
    private var scheduled = false

    func append(_ view: UIView, _ title: String, _ message: String) {
        anchor = view
        pending.append((title, message))
        schedule()
    }

    func clear() {
        anchor = nil
        pending.removeAll()
    }

    private func schedule() {
        guard !scheduled, !pending.isEmpty else { return }
        scheduled = true
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.1) { [weak self] in
            self?.presentNext()
        }
    }

    private func presentNext() {
        scheduled = false
        guard let root = anchor?.window?.rootViewController, let (title, message) = pending.first else { return }
        var presenter = root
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
