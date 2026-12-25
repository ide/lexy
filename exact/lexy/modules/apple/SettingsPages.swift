import Foundation

struct SettingsSection: Equatable {
    let header: String?
    let rows: [SettingsRow]
    let footer: String?

    init(_ header: String?, _ rows: [SettingsRow], _ footer: String? = nil) {
        self.header = header
        self.rows = rows
        self.footer = footer
    }
}

struct SettingsRow: Equatable {
    enum Kind: Equatable {
        case push, prompt, link, action, toggle(Bool), choice(Bool), fact, event
    }

    let id: String
    let title: String
    let detail: String?
    let symbol: String?
    let kind: Kind
    let isEnabled: Bool
    /// What a tap on the row tells Contract
    let message: String

    init(_ id: String, _ title: String, _ detail: String? = nil, _ symbol: String? = nil,
         kind: Kind = .push, isEnabled: Bool = true, sends message: String? = nil) {
        self.id = id
        self.title = title
        self.detail = detail
        self.symbol = symbol
        self.kind = kind
        self.isEnabled = isEnabled
        self.message = message ?? id
    }

    var isSelectable: Bool {
        switch kind {
        case .toggle, .fact, .event: return false
        case .push, .prompt, .link, .action, .choice: return isEnabled
        }
    }
}

/// What each settings page says, from the attributes that Contract gives its list
enum SettingsPages {
    private typealias Section = SettingsSection
    private typealias Row = SettingsRow

    static func sections(_ props: [String: String]) -> [SettingsSection] {
        switch props["page"] {
        case "settings": return settings(props)
        case "states": return states(props)
        case "expo": return expo
        case "session": return session(props)
        default: return []
        }
    }

    private static func settings(_ props: [String: String]) -> [Section] {
        let isDeveloper = props["developer"] == "true", isDemo = props["demo"] == "true"
        var sections: [Section] = []
        if isDeveloper {
            sections.append(Section("Developer Tools", [
                Row("dev-updates", "Updates", "See which version is running and how it was installed.", "square.stack.3d.up.fill", sends: "/settings/updates"),
                Row("dev-data-state", "Data State", "Force loading, offline, error, and empty states.", "cylinder.split.1x2.fill", sends: "/settings/data-state"),
                Row("dev-login", "Login Flow", "Walk the sign-in screens without signing out.", "person.badge.key.fill", sends: "/settings/login"),
                Row("dev-session", "Session", "What the sign-in session did: refreshes, failures and sign-outs.", "clock.arrow.circlepath", sends: "/settings/session"),
                Row("dev-performance", "Performance", "Review available launch and screen measurements.", "gauge.with.dots.needle.67percent", sends: "/settings/performance"),
                Row("dev-eas", "Expo Services", "Open this project’s Expo dashboard.", "cloud.fill", sends: "/settings/eas"),
                Row("developer-mode", "Developer Mode", kind: .toggle(true)),
            ], "Turning this off hides Developer Tools and Try Demo \(props["device"] ?? ""). Open lexy://developer to turn it back on."))
        }
        sections.append(Section("Maps", [
            Row("maps-app", "Maps App", props["maps"], "map.fill", kind: .prompt),
        ], "The app used to open your vehicle’s location for directions."))
        sections.append(Section("Vehicle", [
            Row("edit-name", "Name", props["vehicle-name"], "car.fill", isEnabled: props["name-enabled"] == "true"),
        ]))
        sections.append(Section("Lexus Account", [
            Row("sign-out", "Sign Out", nil, "rectangle.portrait.and.arrow.right", kind: .action, isEnabled: props["signing-out"] != "true"),
        ], isDemo ? "Signed in to the demo Lexus." : nil))
        if isDemo && isDeveloper {
            sections.append(Section("Demo", [
                Row("demo-failures", "Simulate Server Errors", kind: .toggle(props["failures"] == "true")),
            ], "Commands, climate changes and renames fail as a server error does, so you can see how the app recovers."))
        }
        sections.append(Section("Feedback", [
            Row("report-problem", "Report a Problem", "Send feedback and diagnostics", "exclamationmark.bubble.fill"),
        ]))
        sections.append(Section("About", [
            Row("version", "Version", props["version"], kind: .fact),
            Row("built-with", "Built with", props["framework"], kind: .fact),
        ]))
        return sections
    }

    private static func states(_ props: [String: String]) -> [Section] {
        func choice(_ state: String, _ title: String, _ detail: String) -> Row {
            Row("data-state-" + state, title, detail, kind: .choice(state == props["selected-state"]), sends: state)
        }
        let maps = props["provider"] ?? ""
        return [
            Section("Data State", [
                choice("live", "Live", "Use the real Lexus data — no override."),
                choice("loading", "Loading skeleton", "Hold the first-load skeleton."),
                choice("offline-cached", "Offline — cached data", "Show the last-seen dashboard behind the offline banner."),
                choice("offline-empty", "Offline — no cache", "Offline before anything was ever loaded."),
                choice("error-cached", "Fetch error — cached data", "Show the last-seen dashboard behind the refresh-failed banner."),
                choice("error-empty", "Fetch error — no cache", "Force the full-screen “Vehicle data unavailable” error."),
                choice("no-vehicle", "No vehicle on account", "Force the “No vehicle found” empty state."),
            ], "The override applies to the Status and Specs tabs, and resets to Live when the app relaunches."),
            Section("Persisted State", [
                Row("clear-maps", "Clear Maps provider", maps.isEmpty ? "No saved provider" : "Currently \(maps)", kind: .prompt, isEnabled: !maps.isEmpty),
            ], "Forgetting it makes the next map hand-off pick the only app installed, or ask again."),
        ]
    }

    private static let project = "https://expo.dev/accounts/ide/projects/lexy"

    private static let expo = [
        Section("Dashboard", [
            Row("eas-home", "Project Home", "The project overview and its recent activity.", "house.fill", kind: .link, sends: project),
            Row("eas-observe", "Observe", "Launch, render, and navigation metrics from real devices.", "waveform.path.ecg", kind: .link, sends: project + "/observe"),
            Row("eas-workflows", "Workflows", "The runs that build this Exact app.", "flowchart.fill", kind: .link, sends: project + "/workflows"),
            Row("eas-builds", "Builds", "Native builds, their logs, and install links.", "hammer.fill", kind: .link, sends: project + "/builds"),
        ], "Opens expo.dev in Safari for @ide/lexy. You need to be signed in on the dashboard to see anything."),
    ]

    private struct Event: Decodable {
        let at: Double
        let kind: String
        let detail: String
    }

    private static func session(_ props: [String: String]) -> [Section] {
        let summary = Section("Now", [
            Row("session-signed-in", "Signed in", props["signed-in"], kind: .fact),
            Row("session-expires", "Access token expires", props["expiry"], kind: .fact),
            Row("session-signed-in-at", "Last sign-in", props["last-sign-in"], kind: .fact),
            Row("session-refreshes", "Refreshes since", props["refreshes"], kind: .fact),
            Row("session-last-refresh", "Last refresh", props["last-refresh"], kind: .fact),
        ])
        let log = try? JSONDecoder().decode([Event].self, from: Data((props["records"] ?? "").utf8))
        guard let log, !log.isEmpty else {
            let note = log == nil ? "The session log is unavailable." : "Nothing logged yet."
            return [summary, Section("Log", [copyLog(nil)], props["log-loading"] == "true" ? nil : note)]
        }
        let style = Date.FormatStyle(date: .abbreviated, time: .standard)
        let formatted = log.map { ($0, style.format(Date(timeIntervalSince1970: $0.at / 1000))) }
        let report = formatted.map { "\($1) [\($0.at) ms]  \($0.kind): \($0.detail)" }.joined(separator: "\n")
        let rows = formatted.enumerated().map { i, item in
            Row("session-event-\(i)", item.0.kind, "\(item.0.detail)\n\(item.1)", kind: .event)
        }
        return [summary, Section("Log", [copyLog(report)]), Section(nil, rows,
            "Lexy keeps the last 200 session events and the last 100 diagnostics on this device, through sign-outs. A refresh token shows only as the first six hex digits of its SHA-256.")]
    }

    private static func copyLog(_ report: String?) -> Row {
        Row("copy-session-log", "Copy Log", nil, "doc.on.clipboard", kind: .action, isEnabled: report != nil, sends: report)
    }
}
