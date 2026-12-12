import UIKit

@MainActor
final class Presentation {
    private var states: [ObjectIdentifier: [String: String]] = [:]
    private var cleanup: [ObjectIdentifier: () -> Void] = [:]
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
        case "relative":
            if data != old {
                dates[key] = RelativeText(view, data, context)
            }
            dates[key]?.refresh()
        case "login-field":
            guard old == nil, let field = view as? UITextField else { return }
            let item = field.inputAssistantItem
            let leading = item.leadingBarButtonGroups
            let trailing = item.trailingBarButtonGroups
            item.leadingBarButtonGroups = []
            item.trailingBarButtonGroups = []
            cleanup[key] = { [weak item] in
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
                cleanup[key] = { [weak button] in button?.configuration = original }
            }
            let size = Double(data["points"] ?? "") ?? 15
            let symbol = UIImage(systemName: glyph, withConfiguration: UIImage.SymbolConfiguration(pointSize: size))
            configuration.imagePadding = 6
            if name == "small" {
                configuration.buttonSize = .small
                configuration.image = symbol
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
    lazy var interaction = UIContextMenuInteraction(delegate: self)

    func contextMenuInteraction(_ interaction: UIContextMenuInteraction,
                                configurationForMenuAtLocation location: CGPoint) -> UIContextMenuConfiguration? {
        guard let view = interaction.view else { return nil }
        let text = words(view).joined(separator: "\n")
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
        let relative = date.map { RelativeDateTimeFormatter().localizedString(for: $0, relativeTo: now) } ?? "unknown"
        let text = "\(phrase) \(relative)"
        if let label = view as? UILabel {
            label.text = text
        }
        guard let date, tick == nil else { return }
        let elapsed = max(0, now.timeIntervalSince(date))
        tick = context.after(1000 * (60 - elapsed.truncatingRemainder(dividingBy: 60))) { [weak self] in
            self?.tick = nil
            self?.refresh()
        }
    }
}
