import MapKit
import UIKit

/// Where the vehicle is: a map to move around in, or, with `interactive` false, the faint picture of one behind the
/// dashboard's image of the car. It takes `latitude`, `longitude` and, for the pin, `marker-title`.
final class VehicleMap: ExactNativeInstance {
    private let map: LocationMap
    override var view: ExactNativeView { map }
    // A sheet resizes its content between Exact's layouts
    override var containerAutoresizingMask: UIView.AutoresizingMask { .flexibleHeight }

    init(props: [String: String], events: ExactNativeEvents) {
        map = LocationMap(isInteractive: props["interactive"] == "true")
        super.init(events: events)
        map.show(props)
    }

    override func setProps(_ props: [String: String]) throws {
        map.show(props)
    }
}

private final class LocationMap: MKMapView, MKMapViewDelegate {
    private let isInteractive: Bool
    private let pin = MKPointAnnotation()
    private var location: CLLocationCoordinate2D?
    /// Waits for the first layout with a size. MapKit then keeps the center itself while a sheet or a fold resizes the map.
    private var pendingCamera: MKMapCamera?

    init(isInteractive: Bool) {
        self.isInteractive = isInteractive
        super.init(frame: .zero)
        delegate = self
        layer.cornerRadius = 18
        clipsToBounds = true
        showsCompass = false
        // The picture stands still but takes touches, as MapKit's Legal link has to open
        isScrollEnabled = isInteractive
        isZoomEnabled = isInteractive
        isRotateEnabled = isInteractive
        isPitchEnabled = isInteractive
        pointOfInterestFilter = isInteractive ? .includingAll : .excludingAll
        if !isInteractive {
            alpha = 0
            // Show the tiles that came if MapKit cannot finish, as without a network
            DispatchQueue.main.asyncAfter(deadline: .now() + 2.5) { [weak self] in self?.fadeInPicture() }
        }
    }

    required init?(coder: NSCoder) { nil }

    func show(_ props: [String: String]) {
        let latitude = Double(props["latitude"] ?? "") ?? 0, longitude = Double(props["longitude"] ?? "") ?? 0
        if location?.latitude != latitude || location?.longitude != longitude {
            let center = CLLocationCoordinate2D(latitude: latitude, longitude: longitude)
            location = center
            pin.coordinate = center
            // As far as shows the streets around the vehicle, in meters
            pendingCamera = MKMapCamera(lookingAtCenter: center, fromDistance: 976.5625, pitch: 0, heading: 0)
            setNeedsLayout()
        }
        if isInteractive {
            pin.title = props["marker-title"]
            if annotations.isEmpty {
                addAnnotation(pin)
            }
        }
    }

    override func layoutSubviews() {
        super.layoutSubviews()
        if let camera = pendingCamera, !bounds.isEmpty {
            pendingCamera = nil
            setCamera(camera, animated: false)
        }
    }

    /// Shows the picture once it is whole. Without a size, or with tiles missing, MapKit draws the ocean or an empty grid,
    /// which would flash before the street.
    func mapViewDidFinishRenderingMap(_ mapView: MKMapView, fullyRendered: Bool) {
        if fullyRendered, !bounds.isEmpty {
            fadeInPicture()
        }
    }

    func mapView(_ mapView: MKMapView, viewFor annotation: MKAnnotation) -> MKAnnotationView? {
        let view = MKMarkerAnnotationView(annotation: annotation, reuseIdentifier: "car")
        view.glyphImage = UIImage(systemName: "car.fill")
        view.markerTintColor = .systemBlue
        view.displayPriority = .required
        return view
    }

    private func fadeInPicture() {
        guard alpha == 0 else { return }
        // What shows of the map through a wash of the card's color at 52% and a veil of it at 22%
        UIView.animate(withDuration: 0.32) { self.alpha = 0.48 * 0.78 }
    }
}
