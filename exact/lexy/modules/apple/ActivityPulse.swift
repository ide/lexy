import UIKit

/// A group of waiting indicators shares the phase of its first active layer.
@MainActor
final class ActivityPulse: NSObject {
    private struct Member {
        weak var layer: CALayer?
        let depth: Float
    }

    private static let pulse = "lexy.pulse"
    private static let blend = "lexy.pulse.blend"
    private var members: [Member] = []

    override init() {
        super.init()
        for event in [UIAccessibility.reduceMotionStatusDidChangeNotification, UIApplication.didBecomeActiveNotification] {
            NotificationCenter.default.addObserver(self, selector: #selector(refresh), name: event, object: nil)
        }
    }

    func set(_ layer: CALayer, minimum: Float?) {
        let depth = minimum.map { layer.opacity * (1 - $0) }
        guard members.first(where: { $0.layer === layer })?.depth != depth else { return }
        let current = layer.presentation()?.opacity ?? layer.opacity
        remove(layer)
        if let depth {
            members.append(Member(layer: layer, depth: depth))
            if !UIAccessibility.isReduceMotionEnabled { start(layer, depth: depth, current: current) }
        } else if !UIAccessibility.isReduceMotionEnabled {
            blend(layer, offset: current - layer.opacity)
        }
    }

    func remove(_ layer: CALayer) {
        members.removeAll { $0.layer == nil || $0.layer === layer }
        stop(layer)
    }

    private func stop(_ layer: CALayer) {
        layer.removeAnimation(forKey: Self.pulse)
        layer.removeAnimation(forKey: Self.blend)
    }

    @objc private func refresh() {
        members.removeAll { $0.layer == nil }
        for member in members {
            guard let layer = member.layer else { continue }
            if UIAccessibility.isReduceMotionEnabled {
                stop(layer)
            } else if layer.animation(forKey: Self.pulse) == nil {
                start(layer, depth: member.depth, current: layer.opacity)
            }
        }
    }

    private func start(_ layer: CALayer, depth: Float, current: Float) {
        let fade = CABasicAnimation(keyPath: "opacity")
        fade.isAdditive = true
        fade.fromValue = 0
        fade.toValue = -depth
        fade.duration = 0.8
        fade.autoreverses = true
        fade.repeatCount = .infinity
        // UIKit can detach a tab’s views while the command is pending
        fade.isRemovedOnCompletion = false
        fade.timingFunction = CAMediaTimingFunction(name: .easeInEaseOut)
        var origin = CACurrentMediaTime()
        var target = layer.opacity
        for member in members {
            guard let peer = member.layer, peer !== layer,
                  let pulse = peer.animation(forKey: Self.pulse) else { continue }
            origin = peer.convertTime(pulse.beginTime, to: nil)
            // A peer still blending into the group has the right clock but a temporary opacity
            guard member.depth > 0, peer.animation(forKey: Self.blend) == nil,
                  let opacity = peer.presentation()?.opacity else { continue }
            target -= (peer.opacity - opacity) * depth / member.depth
            break
        }
        fade.beginTime = layer.convertTime(origin, from: nil)
        layer.add(fade, forKey: Self.pulse)
        blend(layer, offset: current - target)
    }

    // Fade away only the difference so the shared animation keeps running underneath
    private func blend(_ layer: CALayer, offset: Float) {
        layer.removeAnimation(forKey: Self.blend)
        guard offset != 0 else { return }
        let adjustment = CABasicAnimation(keyPath: "opacity")
        adjustment.isAdditive = true
        adjustment.fromValue = offset
        adjustment.toValue = 0
        adjustment.duration = 0.2
        adjustment.timingFunction = CAMediaTimingFunction(name: .easeOut)
        layer.add(adjustment, forKey: Self.blend)
    }
}
