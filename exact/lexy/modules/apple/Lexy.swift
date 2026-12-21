// MapKit supplies the vehicle map, and LexyModule hosts the app's native views and UIKit hatches.
import Foundation
import MapKit
import Network
import UIKit

final class LexyModule: ExactModule, ExactHatchProvider {
    private lazy var presentation = Presentation(context: context)

    func updateHatch(_ name: String, view: UIView, data: [String: String]) {
        presentation.update(name, view, data)
    }

    func frameHatch(_ name: String, view: UIView, previous: CGRect) {
        presentation.frame(name, view, previous)
    }

    func endHatch(_ name: String, view: UIView) {
        presentation.end(name, view)
    }

    override class var views: [String: ExactNativeFactory] {
        [
            "lexy-page": ExactNativeFactory(for: LexyModule.self, firstFrame: true) { _, _, events in PageEvents(events: events) },
            "lexy-list": ExactNativeFactory(for: LexyModule.self) { _, props, events in SettingsList(props: props, events: events) },
            "lexy-map": ExactNativeFactory(for: LexyModule.self) { _, props, events in MapView(props: props, events: events) },
            "lexy-mark": ExactNativeFactory(for: LexyModule.self) { _, _, events in LexyMark(events: events) },
        ]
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
        center.addObserver(self, selector: #selector(clockChanged), name: UIApplication.significantTimeChangeNotification, object: nil)
        // Report background scene creation immediately because Contract starts with visibility = "visible"
        if UIApplication.shared.applicationState == .background {
            events.message("hidden")
        }
        LexyBackgroundRefresh.syncSchedule()
        monitor.pathUpdateHandler = { [weak self] path in
            DispatchQueue.main.async {
                self?.events.message(path.status == .unsatisfied ? "offline" : "online")
            }
        }
        monitor.start(queue: .main)
    }

    @objc private func hidden() {
        LexyBackgroundRefresh.syncSchedule()
        events.message("hidden")
    }
    @objc private func visible() {
        LexyBackgroundRefresh.syncSchedule()
        events.message("visible")
    }
    @objc private func clockChanged() {
        events.message("clock")
    }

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
