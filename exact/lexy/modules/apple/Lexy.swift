// MapKit supplies the vehicle map, street address and directions. The native
// module also handles device information, feedback and the demo server’s delay.
import CoreLocation
import Foundation
import MapKit
import Network
import UIKit

final class LexyModule: ExactModule {
    override class func didFinishLaunching() {
        LexyBackgroundRefresh.register()
    }

    override class func location(for url: URL) -> String {
        guard let parts = URLComponents(url: url, resolvingAgainstBaseURL: false),
              parts.scheme?.lowercased() == "lexy",
              parts.user == nil, parts.password == nil, parts.port == nil,
              parts.path.isEmpty || parts.path == "/" else { return super.location(for: url) }
        let enabled = parts.queryItems?.contains { $0.name == "developer" && ($0.value == "1" || $0.value == "on") } == true
        let host = parts.host?.lowercased()
        if host == "developer" || (host == "settings" && enabled) {
            return "exact3:///settings?developer=1"
        }
        return super.location(for: url)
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
            "lexy-page": ExactNativeFactory(for: LexyModule.self) { _, _, events in PageEvents(events: events) },
            "lexy-list": ExactNativeFactory(for: LexyModule.self) { _, props, events in SettingsList(props: props, events: events) },
            "lexy-map": ExactNativeFactory(for: LexyModule.self) { _, props, events in MapView(props: props, events: events) },
            "lexy-mark": ExactNativeFactory(for: LexyModule.self) { _, _, events in LexyMark(events: events) },
        ]
    }

    override func later(_ request: [String: Any], reply: ExactReply) {
        if request["op"] as? String == "observe" {
            reply.send(RouteClock.shared.report(limit: request["limit"] as? Int ?? 0))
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
                var sys = utsname()
                uname(&sys)
                let hardwareId = withUnsafePointer(to: &sys.machine) {
                    $0.withMemoryRebound(to: CChar.self, capacity: 1) { String(cString: $0) }
                }
                reply.send([
                    "model": info.isiOSAppOnMac || info.isMacCatalystApp ? "Mac" : UIDevice.current.model,
                    "osVersion": "\(UIDevice.current.systemName) \(UIDevice.current.systemVersion)",
                    "hardwareId": hardwareId,
                    "locale": Locale.current.identifier,
                    "timezone": TimeZone.current.identifier,
                ])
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

// Exact3’s bundled page facts do not change when iOS suspends the app or loses its route.
private final class PageEvents: ExactNativeInstance {
    private let monitor = NWPathMonitor()
    private let anchor = UIView()
    override var view: ExactNativeView { anchor }

    override init(events: ExactNativeEvents) {
        super.init(events: events)
        let center = NotificationCenter.default
        center.addObserver(self, selector: #selector(hidden), name: UIApplication.didEnterBackgroundNotification, object: nil)
        center.addObserver(self, selector: #selector(visible), name: UIApplication.willEnterForegroundNotification, object: nil)
        center.addObserver(self, selector: #selector(backgroundSynced), name: LexyBackgroundRefresh.didSyncNotification, object: nil)
        monitor.pathUpdateHandler = { [weak self] path in
            DispatchQueue.main.async {
                self?.events.message(path.status == .unsatisfied ? "offline" : "online")
            }
        }
        monitor.start(queue: .main)
    }

    @objc private func hidden() {
        LexyBackgroundRefresh.schedule()
        events.message("hidden")
    }
    @objc private func visible() { events.message("visible") }
    @objc private func backgroundSynced() { events.message("background-synced") }

    override func destroy() {
        NotificationCenter.default.removeObserver(self)
        monitor.cancel()
    }
}

// MARK: - <lexy-map>

/// Props: `latitude`, `longitude`, `map-zoom` (a web-map zoom level, default 16),
/// `pin` and `places` ("true" | "false"), `interactive` ("true" | "false"),
/// `marker-title` (the marker's: the car's name).
/// Fade in the dashboard thumbnail after MapKit draws its first region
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

// Apply a new location at the first nonempty layout. MapKit owns the camera
// through later resizes, including interactive sheet and fold transitions.
private final class SizedMap: MKMapView {
    var pendingCamera: MKMapCamera? {
        didSet { if pendingCamera != nil { setNeedsLayout() } }
    }

    override func layoutSubviews() {
        super.layoutSubviews()
        guard !bounds.isEmpty, let camera = pendingCamera else { return }
        pendingCamera = nil
        setCamera(camera, animated: false)
    }
}

private final class MapView: ExactNativeInstance {
    private let map = SizedMap(frame: .zero)
    private let delegate = MapDelegate()
    private let pin = MKPointAnnotation()
    private var requestedZoom: Double?
    private var shown = false
    private let opacity: CGFloat

    init(props: [String: String], events: ExactNativeEvents) {
        // The dashboard combines a 52% card wash with a 22% veil over the map.
        let thumbnail = props["interactive"] == "false"
        opacity = thumbnail ? 0.48 * 0.78 : 1
        super.init(events: events)
        map.layer.cornerRadius = 18
        map.clipsToBounds = true
        map.delegate = delegate
        // The interactive map rides in with the sheet’s native transition
        if thumbnail {
            map.alpha = 0
            delegate.rendered = { [weak self] in self?.fadeIn() }
            // Show partial tiles if MapKit cannot finish rendering offline
            DispatchQueue.main.asyncAfter(deadline: .now() + 2.5) { [weak self] in self?.fadeIn() }
        }
        apply(props)
        events.load()
    }

    override var view: ExactNativeView { map }
    override var containerAutoresizingMask: UIView.AutoresizingMask { .flexibleHeight }
    override func setProps(_ props: [String: String]) throws { apply(props) }

    private func fadeIn() {
        guard !shown else { return }
        shown = true
        UIView.animate(withDuration: 0.32) { self.map.alpha = self.opacity }
    }

    private func apply(_ props: [String: String]) {
        let centre = CLLocationCoordinate2D(latitude: Double(props["latitude"] ?? "") ?? 0, longitude: Double(props["longitude"] ?? "") ?? 0)
        let zoom = Double(props["map-zoom"] ?? "") ?? 16
        if requestedZoom != zoom || pin.coordinate.latitude != centre.latitude || pin.coordinate.longitude != centre.longitude {
            requestedZoom = zoom
            pin.coordinate = centre
            let distance = 40_000_000 / pow(2, zoom) * 1.6
            map.pendingCamera = MKMapCamera(lookingAtCenter: centre, fromDistance: distance, pitch: 0, heading: 0)
        }
        map.pointOfInterestFilter = props["places"] == "false" ? .excludingAll : .includingAll
        let interactive = props["interactive"] != "false"
        map.isScrollEnabled = interactive; map.isZoomEnabled = interactive
        map.isRotateEnabled = interactive; map.isPitchEnabled = interactive
        // status-map-screen: every built-in control hidden, the compass too.
        map.showsCompass = false
        // Still touchable when still: MapKit's Legal link must open.
        map.isUserInteractionEnabled = true
        pin.title = props["marker-title"].flatMap { $0.isEmpty ? nil : $0 }
        if props["pin"] != "false" { if map.annotations.isEmpty { map.addAnnotation(pin) } } else { map.removeAnnotations(map.annotations) }
    }
}
