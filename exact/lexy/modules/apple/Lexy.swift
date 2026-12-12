// MapKit supplies the vehicle map, street address and directions. The native
// module also handles device information, feedback and the demo server’s delay.
import CoreLocation
import Foundation
import MapKit
import UIKit

final class LexyModule: ExactModule {
    override class func location(for url: URL) -> String {
        url.absoluteString == "lexy://developer" ? "exact3:///settings?developer=1" : super.location(for: url)
    }

    private lazy var presentation = Presentation(context: context)

    override func updateHatch(_ name: String, view: UIView, data: [String: String]) {
        presentation.update(name, view, data)
    }

    override func frameHatch(_ name: String, view: UIView, previous: CGRect) {
        presentation.frame(name, view, previous)
    }

    override func endHatch(_ name: String, view: UIView) {
        presentation.end(name, view)
    }

    nonisolated override class var bundledService: ((String, Data) throws -> Data)? { LexyServices.request }

    override class var views: [String: ExactNativeFactory] {
        [
            "lexy-map": ExactNativeFactory(for: LexyModule.self) { _, props, events in MapView(props: props, events: events) },
            "lexy-mark": ExactNativeFactory(for: LexyModule.self) { _, _, events in LexyMark(events: events) },
        ]
    }

    override func later(_ request: [String: Any], reply: ExactReply) {
        if request["op"] as? String == "wait" {
            let ms = (request["ms"] as? Double) ?? 0
            if ms <= 0 { return reply.send([:]) }
            DispatchQueue.main.asyncAfter(deadline: .now() + ms / 1000) { reply.send([:]) }
            return
        }
        if request["op"] as? String == "observe" {
            reply.fail("This host does not provide Observe metrics. Use the session log for local diagnostics.")
            return
        }
        if request["op"] as? String == "link" {
            guard let text = request["url"] as? String, let url = URL(string: text),
                  url.scheme == "https", url.user == nil, url.password == nil, url.port == nil,
                  ["apps.apple.com", "ctlexusapp.com", "expo.dev", "maps.apple.com", "www.google.com", "www.waze.com"].contains(url.host ?? "") else {
                return reply.fail("Unsupported link. Use an HTTPS link to a Lexy destination.")
            }
            UIApplication.shared.open(url) { opened in reply.send(["opened": opened]) }
            return
        }
        if request["op"] as? String == "open" {
            guard let text = request["url"] as? String, let url = URL(string: text),
                  let scheme = url.scheme, ["maps", "comgooglemaps", "waze"].contains(scheme)
                    || (scheme == "https" && ["maps.apple.com", "www.google.com", "waze.com"].contains(url.host ?? "")) else {
                return reply.fail("Invalid maps URL. Choose Apple Maps, Google Maps or Waze.")
            }
            DispatchQueue.main.async { UIApplication.shared.open(url) { opened in reply.send(["opened": opened]) } }
            return
        }
        // The device's own name, for the words that name it: UIDevice's model
        // ("iPhone", "iPad", which an iPhone app keeps on an iPad), and "Mac"
        // on the Mac, an iOS build there included.
        if request["op"] as? String == "device" {
            DispatchQueue.main.async {
                let info = ProcessInfo.processInfo
                reply.send(["model": info.isiOSAppOnMac || info.isMacCatalystApp ? "Mac" : UIDevice.current.model])
            }
            return
        }
        // Which maps apps are installed: canOpenURL on each one's scheme
        // (declared under LSApplicationQueriesSchemes in app.json).
        if request["op"] as? String == "installed" {
            DispatchQueue.main.async {
                let has = { (scheme: String) in URL(string: "\(scheme)://").map(UIApplication.shared.canOpenURL) ?? false }
                reply.send(["apple": has("maps"), "google": has("comgooglemaps"), "waze": has("waze")])
            }
            return
        }
        guard request["op"] as? String == "geocode",
              let latitude = request["latitude"] as? Double, let longitude = request["longitude"] as? Double else {
            return reply.fail("Unknown request or missing coordinates. Send geocode with latitude and longitude.")
        }
        CLGeocoder().reverseGeocodeLocation(CLLocation(latitude: latitude, longitude: longitude)) { placemarks, error in
            if let error { return reply.fail(error.localizedDescription) }
            let place = placemarks?.first
            let number = place?.subThoroughfare?.trimmingCharacters(in: .whitespaces) ?? ""
            let street = place?.thoroughfare?.trimmingCharacters(in: .whitespaces) ?? ""
            let line: String
            if !street.isEmpty {
                line = number.isEmpty || street == number || street.hasPrefix(number + " ") ? street : "\(number) \(street)"
            } else {
                line = place?.name?.trimmingCharacters(in: .whitespaces) ?? ""
            }
            reply.send(["line": line])
        }
    }

    override func call(_ request: [String: Any]) throws -> [String: Any] {
        if request["op"] as? String == "copy", let text = request["text"] as? String {
            UIPasteboard.general.string = text
            return ["ok": true]
        }
        if request["op"] as? String == "performance-clock" {
            return ["ms": ProcessInfo.processInfo.systemUptime * 1000, "epoch": Date().timeIntervalSince1970 * 1000]
        }
        guard request["op"] as? String == "haptic" else { throw NSError(domain: "LexyModule", code: 1, userInfo: [NSLocalizedDescriptionKey: "Unknown Lexy request. Use copy, haptic or performance-clock."]) }
        switch request["style"] as? String {
        case "selection": UISelectionFeedbackGenerator().selectionChanged()
        case "impact-light": UIImpactFeedbackGenerator(style: .light).impactOccurred()
        case "success": UINotificationFeedbackGenerator().notificationOccurred(.success)
        case "warning": UINotificationFeedbackGenerator().notificationOccurred(.warning)
        case "error": UINotificationFeedbackGenerator().notificationOccurred(.error)
        default: UIImpactFeedbackGenerator(style: .medium).impactOccurred()
        }
        return ["ok": true]
    }
}
let exactModule: ExactModule.Type = LexyModule.self

// MARK: - <lexy-map>

/// Props: `latitude`, `longitude`, `map-zoom` (a web-map zoom level, default 16),
/// `pin` and `places` ("true" | "false"), `interactive` ("true" | "false"),
/// `marker-title` (the marker's: the car's name).
/// The map fades in once MapKit has drawn its first region, as Lexy's does.
private final class MapDelegate: NSObject, MKMapViewDelegate {
    var rendered: (() -> Void)?
    /// Only a whole render at the map's own size shows the car's region:
    /// one at no size, or with tiles still missing, is MapKit's ocean or
    /// its empty grid, which would flash before the street.
    func mapViewDidFinishRenderingMap(_ mapView: MKMapView, fullyRendered: Bool) {
        if fullyRendered, !mapView.bounds.isEmpty { rendered?() }
    }
    func mapView(_ mapView: MKMapView, viewFor annotation: MKAnnotation) -> MKAnnotationView? {
        let view = MKMarkerAnnotationView(annotation: annotation, reuseIdentifier: "car")
        view.glyphImage = UIImage(systemName: "car.fill")
        view.markerTintColor = .systemBlue
        view.displayPriority = .required
        return view
    }
}

/// A map that sets its camera again once it has a size: a camera set at no
/// size frames the wrong region until the next render.
private final class SizedMap: MKMapView {
    var cameraAtSize: MKMapCamera?
    private var sized = CGSize.zero
    override func layoutSubviews() {
        super.layoutSubviews()
        guard bounds.size != sized, !bounds.isEmpty else { return }
        sized = bounds.size
        if let c = cameraAtSize { setCamera(c, animated: false) }
    }
}

private final class MapView: ExactNativeInstance {
    private let map = SizedMap(frame: .zero)
    private let delegate = MapDelegate()
    private let pin = MKPointAnnotation()
    private var shown = false

    init(props: [String: String], events: ExactNativeEvents) {
        super.init(events: events)
        map.delegate = delegate
        map.alpha = 0
        delegate.rendered = { [weak self] in self?.fadeIn() }
        // Shown anyway if the tiles never finish (offline): late, not wrong.
        DispatchQueue.main.asyncAfter(deadline: .now() + 2.5) { [weak self] in self?.fadeIn() }
        apply(props)
        events.load()
    }

    override var view: ExactNativeView { map }
    override func setProps(_ props: [String: String]) throws { apply(props) }

    private func fadeIn() {
        guard !shown else { return }
        shown = true
        UIView.animate(withDuration: 0.32) { self.map.alpha = 1 }
    }

    private func apply(_ props: [String: String]) {
        let centre = CLLocationCoordinate2D(latitude: Double(props["latitude"] ?? "") ?? 0, longitude: Double(props["longitude"] ?? "") ?? 0)
        let zoom = Double(props["map-zoom"] ?? "") ?? 16
        // A web-map zoom level as a camera distance: zoom 16 is a few blocks.
        let distance = 40_000_000 / pow(2, zoom) * 1.6
        let camera = MKMapCamera(lookingAtCenter: centre, fromDistance: distance, pitch: 0, heading: 0)
        map.cameraAtSize = camera
        map.setCamera(camera, animated: false)
        map.pointOfInterestFilter = props["places"] == "false" ? .excludingAll : .includingAll
        let interactive = props["interactive"] != "false"
        map.isScrollEnabled = interactive; map.isZoomEnabled = interactive
        map.isRotateEnabled = interactive; map.isPitchEnabled = interactive
        // status-map-screen: every built-in control hidden, the compass too.
        map.showsCompass = false
        // Still touchable when still: MapKit's Legal link must open.
        map.isUserInteractionEnabled = true
        pin.coordinate = centre
        pin.title = props["marker-title"].flatMap { $0.isEmpty ? nil : $0 }
        if props["pin"] != "false" { if map.annotations.isEmpty { map.addAnnotation(pin) } } else { map.removeAnnotations(map.annotations) }
    }
}
