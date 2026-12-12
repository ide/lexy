import UIKit

@MainActor
final class Presentation {
    private var states: [ObjectIdentifier: [String: String]] = [:]
    private var cleanup: [ObjectIdentifier: () -> Void] = [:]
    private let failures = FailureQueue()
    private let groups = NSHashTable<UIView>.weakObjects()
    private let refresh = UIActivityIndicatorView(style: .medium)
    private let start = CACurrentMediaTime()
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
            guard old == nil else { return }
            groups.add(view)
            let observer = NotificationCenter.default.addObserver(
                forName: UIResponder.keyboardDidShowNotification, object: nil, queue: .main
            ) { [weak view] _ in
                DispatchQueue.main.async {
                    guard let view, let window = view.window else { return }
                    window.layoutIfNeeded()
                    let reveal = { [weak view] in
                        guard let view, view.window != nil, let scroll = view.enclosingScroll else { return }
                        scroll.reveal(view)
                    }
                    if let transition = view.owner?.transitionCoordinator {
                        transition.animate(alongsideTransition: nil, completion: { _ in reveal() })
                    } else {
                        reveal()
                    }
                }
            }
            cleanup[key] = { [weak view, weak groups] in
                NotificationCenter.default.removeObserver(observer)
                if let view { groups?.remove(view) }
            }
        case "relative":
            if data != old {
                dates[key] = RelativeText(view, data, context)
            }
            dates[key]?.refresh()
        case "vertical":
            guard let scroll = view as? UIScrollView else { return }
            if data["refresh"] != old?["refresh"] {
                DispatchQueue.main.async { [weak self, weak scroll] in
                    guard let self, let scroll, let item = scroll.owner?.navigationItem else { return }
                    if states[key]?["refresh"] == "true" {
                        refresh.accessibilityLabel = "Getting latest status"
                        refresh.startAnimating()
                        let indicator = UIBarButtonItem(customView: refresh)
                        if #available(iOS 26, *) { indicator.hidesSharedBackground = true }
                        item.rightBarButtonItem = indicator
                    } else if item.rightBarButtonItem?.customView === refresh {
                        item.rightBarButtonItem = nil
                        refresh.stopAnimating()
                    }
                }
            }
            guard old == nil else { return }
            // The skeleton compiles Swift for iOS 16 before exact.mjs applies Lexy’s minimum.
            guard #available(iOS 26, *) else { preconditionFailure("Lexy requires iOS 26.") }
            let edges = data["screen"] == "status" ? [scroll.topEdgeEffect, scroll.bottomEdgeEffect] : []
            let styles = edges.map { $0.style }
            // A drag that starts and ends inside a full-width row can otherwise
            // reach touchUpInside when the scroll view only scrolls vertically.
            let rows = RowDrag()
            scroll.addGestureRecognizer(rows.gesture)
            for edge in edges { edge.style = .soft }
            cleanup[key] = {
                rows.gesture.view?.removeGestureRecognizer(rows.gesture)
                for (edge, style) in zip(edges, styles) { edge.style = style }
            }
            // A pushed route can be installed before its navigation bar contributes an inset.
            DispatchQueue.main.async { [weak scroll, weak self] in
                guard let scroll, self?.states[key] != nil else { return }
                let owner = scroll.owner
                let fit = { [weak self, weak scroll] in
                    guard let scroll, self?.states[key] != nil, !scroll.isTracking,
                          !scroll.isDecelerating, scroll.adjustedContentInset.top > 0 else { return }
                    // Ask UIKit to expand a large title that started collapsed during the push.
                    if owner?.navigationItem.largeTitleDisplayMode == .always && owner?.navigationController?.viewControllers.first !== owner {
                        scroll.contentOffset.y = -scroll.bounds.height
                        owner?.view.layoutIfNeeded()
                    }
                    // The keyboard can finish appearing before the navigation push ends.
                    if let group = self?.groups.allObjects.first(where: { $0.enclosingScroll === scroll }) {
                        scroll.reveal(group)
                    } else {
                        scroll.contentOffset.y = -scroll.adjustedContentInset.top
                    }
                }
                if let transition = owner?.transitionCoordinator {
                    transition.animate(alongsideTransition: { _ in fit() }, completion: { _ in fit() })
                } else {
                    fit()
                }
            }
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
            if let old {
                if data["serial"] != old["serial"] { field.becomeFirstResponder() }
                return
            }
            if name == "focus-field" || data["open"] == "true" {
                DispatchQueue.main.async { [weak self, weak field] in
                    guard self?.states[key] != nil, let field, field.window != nil else { return }
                    field.becomeFirstResponder()
                }
            }
            guard name == "login-field" else { return }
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
                field?.leftView = left
                field?.rightView = right
                field?.leftViewMode = leftMode
                field?.rightViewMode = rightMode
                item?.leadingBarButtonGroups = leading
                item?.trailingBarButtonGroups = trailing
            }
        case "detail", "clipped":
            if old == nil {
                let clips = view.clipsToBounds
                cleanup[key] = { [weak view] in view?.clipsToBounds = clips }
            }
            view.clipsToBounds = true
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
                cleanup[key] = { [weak button] in
                    button?.configuration = original
                }
            }
            let size = Double(data["points"] ?? "") ?? 15
            let symbol = UIImage(systemName: glyph, withConfiguration: UIImage.SymbolConfiguration(pointSize: size))
            configuration.imagePadding = 6
            if name == "command-icon" {
                configuration.titleTextAttributesTransformer = UIConfigurationTextAttributesTransformer { incoming in
                    var attributes = incoming
                    attributes.font = .systemFont(ofSize: 13, weight: .semibold)
                    return attributes
                }
            }
            if name == "small" {
                configuration.buttonSize = .small
                if glyph == "map.fill" {
                    let accent = UIColor { traits in
                        traits.userInterfaceStyle == .dark
                            ? UIColor(displayP3Red: 1, green: 0.27, blue: 0.28, alpha: 1)
                            : UIColor(displayP3Red: 0.91, green: 0.11, blue: 0.14, alpha: 1)
                    }
                    configuration.image = symbol?.withTintColor(accent, renderingMode: .alwaysOriginal)
                    configuration.imagePadding = 8
                } else {
                    configuration.image = symbol
                }
            } else {
                let colors: [String: UIColor] = [
                    "-exact-system-green": .systemGreen, "-exact-system-orange": .systemOrange,
                    "-exact-system-blue": .systemBlue, "-exact-system-red": .systemRed,
                    "-exact-system-cyan": .systemCyan, "-exact-system-yellow": .systemYellow
                ]
                configuration.imagePlacement = .top
                configuration.contentInsets = .init(top: 4, leading: 4, bottom: 4, trailing: 4)
                configuration.image = symbol?.withTintColor(colors[data["ink"] ?? ""] ?? .label, renderingMode: .alwaysOriginal)
            }
            button.configuration = configuration
        case "presentation", "body-glide":
            if data["pulse"] != old?["pulse"] { pulse(view.layer, data["pulse"] ?? "") }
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
            turn.duration = 0.3
            turn.timingFunction = CAMediaTimingFunction(name: .easeInEaseOut)
            turn.isRemovedOnCompletion = false
            turn.fillMode = .forwards
            view.layer.add(turn, forKey: "lexy.turn")
        case "selection":
            guard old != data else { return }
            cleanup.removeValue(forKey: key)?()
            if data["copyable"] == "true" {
                let menu = CopyMenu()
                menu.report = data["report"] ?? ""
                let enabled = view.isUserInteractionEnabled
                view.isUserInteractionEnabled = true
                view.addInteraction(menu.interaction)
                cleanup[key] = { [weak view] in
                    view?.removeInteraction(menu.interaction)
                    view?.isUserInteractionEnabled = enabled
                }
            }
        default: break
        }
    }

    private func pulse(_ layer: CALayer, _ name: String) {
        layer.removeAnimation(forKey: "lexy.pulse")
        guard !name.isEmpty else { return }
        let climate = name == "climateWriting"
        let fade = CABasicAnimation(keyPath: "opacity")
        fade.fromValue = climate ? 1 : 0.4
        fade.toValue = climate ? 0.6 : 1
        fade.duration = climate ? 0.9 : 0.8
        fade.autoreverses = true
        fade.repeatCount = .infinity
        fade.timingFunction = CAMediaTimingFunction(name: .easeInEaseOut)
        if !climate { fade.beginTime = layer.convertTime(start, from: nil) }
        layer.add(fade, forKey: "lexy.pulse")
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
        } else if name == "detail", previous.height != view.frame.height {
            let from = layer.presentation()?.frame ?? previous
            let height = CABasicAnimation(keyPath: "bounds.size.height")
            height.fromValue = from.height
            let position = CABasicAnimation(keyPath: "position.y")
            position.fromValue = from.minY + from.height * layer.anchorPoint.y
            let group = CAAnimationGroup()
            group.animations = [height, position]
            group.duration = 0.3
            group.timingFunction = CAMediaTimingFunction(name: .easeInEaseOut)
            layer.add(group, forKey: "lexy.detail")
        }
    }

    func end(_ name: String, _ view: UIView) {
        let key = ObjectIdentifier(view)
        states[key] = nil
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
private final class CopyMenu: NSObject, UIContextMenuInteractionDelegate {
    var report = ""
    lazy var interaction = UIContextMenuInteraction(delegate: self)

    func contextMenuInteraction(_ interaction: UIContextMenuInteraction,
                                configurationForMenuAtLocation location: CGPoint) -> UIContextMenuConfiguration? {
        guard let view = interaction.view else { return nil }
        let text = report.isEmpty ? words(view).joined(separator: "\n") : report
        guard !text.isEmpty else { return nil }
        return UIContextMenuConfiguration(identifier: nil, previewProvider: nil) { _ in
            UIMenu(children: [UIAction(title: "Copy", image: UIImage(systemName: "doc.on.doc")) { _ in
                UIPasteboard.general.string = text
            }])
        }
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
        if let label = view as? UILabel {
            label.text = text
            label.accessibilityLabel = text
            if let button = label.superview as? UIControl {
                button.accessibilityLabel = text
            }
        }
        guard let date, tick == nil else { return }
        let elapsed = max(0, now.timeIntervalSince(date))
        tick = context.after(1000 * (60 - elapsed.truncatingRemainder(dividingBy: 60))) { [weak self] in
            self?.tick = nil
            self?.refresh()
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
        guard let row = touch.view as? SceneControl, let scroll = recognizer.view else { return false }
        return row.bounds.width > scroll.bounds.width / 2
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

private extension UIScrollView {
    func reveal(_ group: UIView) {
        let visible = bounds.inset(by: adjustedContentInset)
        let fields = group.convert(group.bounds, to: self)
        let overlap = fields.maxY + 8 - visible.maxY
        guard overlap > 0, !isTracking, !isDecelerating else { return }
        let bottom = contentSize.height + adjustedContentInset.bottom - bounds.height
        let y = min(contentOffset.y + overlap, bottom)
        if y > contentOffset.y {
            setContentOffset(CGPoint(x: contentOffset.x, y: y), animated: true)
        }
    }
}

private extension UIView {
    var owner: UIViewController? {
        sequence(first: self as UIResponder, next: { $0.next }).first { $0 is UIViewController } as? UIViewController
    }

    var enclosingScroll: UIScrollView? {
        sequence(first: self, next: { $0.superview }).first { $0 is UIScrollView } as? UIScrollView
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
