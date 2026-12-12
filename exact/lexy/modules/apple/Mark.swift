import UIKit

final class LexyMark: ExactNativeInstance {
    private let mark = MarkView()
    override var view: ExactNativeView { mark }
}

private final class MarkView: UIView {
    override init(frame: CGRect) {
        super.init(frame: frame)
        isOpaque = false
        contentMode = .redraw
        guard #available(iOS 17, *) else { return }
        registerForTraitChanges([UITraitUserInterfaceStyle.self, UITraitAccessibilityContrast.self]) {
            (view: MarkView, _: UITraitCollection) in view.setNeedsDisplay()
        }
    }

    override func traitCollectionDidChange(_ previous: UITraitCollection?) {
        super.traitCollectionDidChange(previous)
        if #unavailable(iOS 17) { setNeedsDisplay() }
    }

    required init?(coder: NSCoder) { nil }

    override func draw(_ rect: CGRect) {
        guard let context = UIGraphicsGetCurrentContext() else { return }
        // The original mark has a square view box at (148, 163) with a side of 744 units
        context.scaleBy(x: bounds.width / 744, y: bounds.height / 744)
        context.translateBy(x: -148, y: -163)

        func shade(_ color: UIColor, _ opacity: [CGFloat], _ offsets: [CGFloat], from: CGPoint, to: CGPoint) {
            let colors = opacity.map { color.resolvedColor(with: traitCollection).withAlphaComponent($0).cgColor }
            guard let gradient = CGGradient(colorsSpace: nil, colors: colors as CFArray, locations: offsets) else { return }
            context.saveGState()
            context.clip()
            context.drawLinearGradient(gradient, start: from, end: to, options: [.drawsBeforeStartLocation, .drawsAfterEndLocation])
            context.restoreGState()
        }

        context.move(to: CGPoint(x: 436.58, y: 896.58))
        context.addArc(center: CGPoint(x: 520.09273, y: 534.79372), radius: 371.3,
                       startAngle: 1.79765707, endAngle: -1.04891562, clockwise: false)
        context.addLine(to: CGPoint(x: 692.33, y: 235.29))
        context.addArc(center: CGPoint(x: 520.08144, y: 534.79072), radius: 345.5,
                       startAngle: -1.04887260, endAngle: 1.79763223, clockwise: true)
        context.closePath()
        shade(.label, [0.9, 0.55, 0.2], [0, 0.55, 0.95], from: CGPoint(x: 0, y: 163), to: CGPoint(x: 0, y: 906))

        context.move(to: CGPoint(x: 706.31, y: 213.57))
        context.addArc(center: CGPoint(x: 520.10417, y: 534.80368), radius: 371.3,
                       startAngle: -1.04546812, endAngle: -0.00873612, clockwise: false)
        context.addLine(to: CGPoint(x: 865.59, y: 531.78))
        context.addArc(center: CGPoint(x: 520.10322, y: 534.80282), radius: 345.5,
                       startAngle: -0.00874923, endAngle: -1.04546956, clockwise: true)
        context.closePath()
        context.setFillColor(UIColor.systemRed.resolvedColor(with: traitCollection).cgColor)
        context.fillPath()

        context.move(to: CGPoint(x: 891.36, y: 539.98))
        context.addArc(center: CGPoint(x: 520.09609, y: 534.80347), radius: 371.3,
                       startAngle: 0.01394210, endAngle: 0.87264046, clockwise: false)
        context.addLine(to: CGPoint(x: 742.18, y: 799.47))
        context.addArc(center: CGPoint(x: 520.10368, y: 534.79594), radius: 345.5,
                       startAngle: 0.87269031, endAngle: 0.01396300, clockwise: true)
        context.closePath()
        shade(.systemRed, [0.7, 0.12], [0, 1], from: CGPoint(x: 878, y: 540), to: CGPoint(x: 750, y: 809))

        context.move(to: CGPoint(x: 505.19, y: 370.66))
        context.addArc(center: CGPoint(x: 517.12013, y: 377.98611), radius: 14.0,
                       startAngle: -2.59088099, endAngle: -1.54723219, clockwise: false)
        context.addLine(to: CGPoint(x: 592.07, y: 365.79))
        context.addArc(center: CGPoint(x: 591.95344, y: 370.78864), radius: 5.0,
                       startAngle: -1.54748145, endAngle: 0.56364603, clockwise: false)
        context.addLine(to: CGPoint(x: 440.06, y: 620.08))
        context.addArc(center: CGPoint(x: 450.19822, y: 626.50000), radius: 12.0,
                       startAngle: -2.57708489, endAngle: 1.57064838, clockwise: true)
        context.addLine(to: CGPoint(x: 742.55, y: 638.5))
        context.addArc(center: CGPoint(x: 742.55174, y: 642.50000), radius: 4.0,
                       startAngle: -1.57123197, endAngle: 0.84053498, clockwise: false)
        context.addLine(to: CGPoint(x: 697.02, y: 688.72))
        context.addArc(center: CGPoint(x: 693.67909, y: 685.00001), radius: 5.0,
                       startAngle: 0.83903342, endAngle: 1.56861406, clockwise: false)
        context.addLine(to: CGPoint(x: 394.9, y: 690.0))
        context.addArc(center: CGPoint(x: 394.90215, y: 642.00000), radius: 48.0,
                       startAngle: 1.57084105, endAngle: -2.59083460, clockwise: false)
        context.closePath()
        shade(.label, [1, 0.78], [0, 1], from: CGPoint(x: 0, y: 364), to: CGPoint(x: 0, y: 690))
    }
}
