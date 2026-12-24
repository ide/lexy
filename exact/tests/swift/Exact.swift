// Stands in for the parts of Exact's app that its HatchHost.swift and Lexy's modules use
import ExactBackgroundAdapter
import UIKit
@_exported import ExactAppModules

/// Exact's session, as far as the hatch host reads it: the view of each node, and the hatch that Contract gives it
final class SessionView: UIView {
    var views: [UInt32: UIView] = [:]
    var snapshot: Snapshot? = Snapshot()
    let module = LexyModule(context: ExactModuleContext())

    func refuse(_ message: String) { fatalError(message) }
}

final class Snapshot {
    /// A hatch's name and its data, by node
    var hatches: [UInt32: (name: String, data: [String: String])] = [:]
    var raw: Snapshot { self }

    func subtree(_ roots: [UInt32]) -> [UInt32] { roots }
}

enum SceneTable: UInt32 { case hatch }

/// The name and data as the engine writes them, with a zero byte in between
func exact_snapshot_side_text(_ snapshot: Snapshot, _ table: UInt32, _ node: UInt64, _ count: Int) -> String {
    guard let (name, data) = snapshot.hatches[UInt32(node)] else { return "" }
    return "\(name)\0\(String(decoding: try! JSONEncoder().encode(data), as: UTF8.self))"
}

func stringBytes(_ read: (Int) -> String) -> String { read(0) }
func exact_session_free(_ session: UnsafeMutableRawPointer) {}
func exactAppHatch(_ name: String) -> ExactModule.Type? { exactModule }

enum AppModuleHost {
    static func owned(by session: SessionView) -> SessionView { session }
}

extension SessionView {
    func module(_ type: ExactModule.Type) -> ExactModule { module }
}

/// Exact's own control, for which RowDrag looks
class SceneControl: UIControl {}

final class AppDelegate: NSObject, UIApplicationDelegate {
    let host = BackgroundHost()
}

final class BackgroundHost {
    let coordinator = ExactBackgroundCoordinator()
}

func exactBackgroundHost(for app: AppDelegate) -> BackgroundHost? { app.host }
