import UIKit

// Exact owns navigation and application state. UIKit owns section layout,
// accessories, selection and the lifetime of cells on screen.
@MainActor
final class SettingsList: ExactNativeInstance {
    private let table = SettingsTable(frame: .zero, style: .insetGrouped)
    override var view: ExactNativeView { table }

    init(props: [String: String], events: ExactNativeEvents) {
        super.init(events: events)
        table.send = { [weak self] in self?.events.change($0) }
        if props["page"] == "settings" {
            // A zero-height table footer restores UIKit’s default grouped spacing
            table.tableFooterView = UIView(frame: CGRect(x: 0, y: 0, width: 0, height: CGFloat.leastNormalMagnitude))
        }
        table.dataSource = table
        table.delegate = table
        table.apply(props)
        events.load()
    }

    override func setProps(_ props: [String: String]) throws {
        table.apply(props)
    }
}

private struct Section: Equatable {
    let header: String?
    let rows: [Row]
    let footer: String?

    init(_ header: String?, _ rows: [Row], _ footer: String? = nil) {
        self.header = header
        self.rows = rows
        self.footer = footer
    }
}

private struct Row: Equatable {
    enum Kind: Equatable {
        case push, prompt, link, toggle(Bool), choice(Bool), action, fact, event
    }
    let id: String
    let title: String
    let detail: String?
    let symbol: String?
    let kind: Kind
    let enabled: Bool

    init(_ id: String, _ title: String, _ detail: String? = nil, _ symbol: String? = nil,
         kind: Kind = .push, enabled: Bool = true) {
        self.id = id
        self.title = title
        self.detail = detail
        self.symbol = symbol
        self.kind = kind
        self.enabled = enabled
    }
}

private final class SettingsTable: UITableView, UITableViewDataSource, UITableViewDelegate {
    var send: ((String) -> Void)?
    private var sections: [Section] = []
    private var book = false
    private var report = ""
    private var providers: [(id: String, title: String)] = []

    func apply(_ props: [String: String]) {
        let previous = sections
        let wasBook = book
        book = props["book"] == "yes"
        switch props["page"] {
        case "settings": sections = settings(props)
        case "states": sections = states(props)
        case "expo": sections = dashboard
        case "session": sections = session(props)
        default: return
        }
        let animated = window != nil && !UIAccessibility.isReduceMotionEnabled
        let enabled = UIView.areAnimationsEnabled
        if animated { UIView.setAnimationsEnabled(true) }
        defer { UIView.setAnimationsEnabled(enabled) }
        if previous != sections {
            if animated, props["page"] == "session", previous.count == 2, sections.count == 3 {
                // The summary and Copy Log stay in place as the log arrives
                performBatchUpdates {
                    reconfigureRows(at: (indexPathsForVisibleRows ?? []).filter { $0.section < 2 })
                    insertSections([2], with: .fade)
                }
            } else {
                reloadData()
            }
        }
        if book != wasBook {
            for case let cell as ActionCell in visibleCells { cell.align(book: book, animated: true) }
        }
    }

    private func settings(_ p: [String: String]) -> [Section] {
        var list = [Section]()
        let demo = p["demo"] == "yes"
        providers = [("apple", "Apple Maps"), ("google", "Google Maps"), ("waze", "Waze")].filter { p[$0.0] == "yes" }
        if p["developer"] == "yes" {
            list.append(Section("Developer Tools", [
                Row("dev-updates", "Updates", "See which version is running and how it was installed.", "square.stack.3d.up.fill"),
                Row("dev-data-state", "Data State", "Force loading, offline, error, and empty states.", "cylinder.split.1x2.fill"),
                Row("dev-login", "Login Flow", "Walk the sign-in screens without signing out.", "person.badge.key.fill"),
                Row("dev-session", "Session", "What the sign-in session did: refreshes, failures and sign-outs.", "clock.arrow.circlepath"),
                Row("dev-performance", "Performance", "Review available launch and screen measurements.", "gauge.with.dots.needle.67percent"),
                Row("dev-eas", "Expo Services", "Open this project’s Expo dashboard.", "cloud.fill"),
                Row("developer-mode", "Developer Mode", kind: .toggle(true))
            ], "Turning this off hides Developer Tools and Try Demo \(p["device"] ?? "on this device"). Open lexy://developer to turn it back on."))
        }
        list.append(Section("Maps", [
            Row("maps-app", "Maps App", p["maps"], "map.fill", kind: .prompt)
        ], "The app used to open your vehicle’s location for directions."))
        list.append(Section("Vehicle", [
            Row("edit-name", "Name", p["vehicle-name"], "car.fill", enabled: p["name-enabled"] == "yes")
        ]))
        list.append(Section("Lexus Account", [
            Row("sign-out", "Sign Out", nil, "rectangle.portrait.and.arrow.right", kind: .action, enabled: p["signing-out"] != "yes")
        ], demo ? "Signed in to the demo Lexus." : nil))
        if demo && p["developer"] == "yes" {
            list.append(Section("Demo", [
                Row("demo-failures", "Simulate Server Errors", kind: .toggle(p["failures"] == "yes"))
            ], "Commands, climate changes and renames fail as a server error does, so you can see how the app recovers."))
        }
        list.append(Section("Feedback", [
            Row("report-problem", "Report a Problem", "Send feedback and diagnostics", "exclamationmark.bubble.fill")
        ]))
        list.append(Section("About", [
            Row("version", "Version", p["version"], kind: .fact),
            Row("built-with", "Built with", p["framework"], kind: .fact)
        ]))
        return list
    }

    private func states(_ p: [String: String]) -> [Section] {
        func choice(_ id: String, _ title: String, _ detail: String) -> Row {
            Row("data-state-" + id, title, detail, kind: .choice(id == p["selected-state"]))
        }
        let maps = p["provider"] ?? ""
        return [
            Section("Data State", [
                choice("live", "Live", "Use the real Lexus data — no override."),
                choice("loading", "Loading skeleton", "Hold the first-load skeleton."),
                choice("offline-cached", "Offline — cached data", "Show the last-seen dashboard behind the offline banner."),
                choice("offline-empty", "Offline — no cache", "Offline before anything was ever loaded."),
                choice("error-cached", "Fetch error — cached data", "Show the last-seen dashboard behind the refresh-failed banner."),
                choice("error-empty", "Fetch error — no cache", "Force the full-screen “Vehicle data unavailable” error."),
                choice("no-vehicle", "No vehicle on account", "Force the “No vehicle found” empty state.")
            ], "The override applies to the Status and Specs tabs, and resets to Live when the app relaunches."),
            Section("Persisted State", [
                Row("clear-maps", "Clear Maps provider", maps.isEmpty ? "No saved provider" : "Currently \(maps)", kind: .prompt, enabled: !maps.isEmpty)
            ], "Forgetting it makes the next map hand-off pick the only app installed, or ask again.")
        ]
    }

    private let dashboard = [
        Section("Dashboard", [
            Row("eas-home", "Project Home", "The project overview and its recent activity.", "house.fill", kind: .link),
            Row("eas-observe", "Observe", "Launch, render, and navigation metrics from real devices.", "waveform.path.ecg", kind: .link),
            Row("eas-workflows", "Workflows", "The runs that build this Exact app.", "flowchart.fill", kind: .link),
            Row("eas-builds", "Builds", "Native builds, their logs, and install links.", "hammer.fill", kind: .link)
        ], "Opens expo.dev in Safari for @ide/lexy. You need to be signed in on the dashboard to see anything.")
    ]

    private struct Event: Decodable {
        let at: Double
        let kind: String
        let detail: String
    }

    private func session(_ p: [String: String]) -> [Section] {
        let summary = Section("Now", [
            Row("session-signed-in", "Signed in", p["signed-in"], kind: .fact),
            Row("session-expires", "Access token expires", p["expiry"], kind: .fact),
            Row("session-signed-in-at", "Last sign-in", p["last-sign-in"], kind: .fact),
            Row("session-refreshes", "Refreshes since", p["refreshes"], kind: .fact),
            Row("session-last-refresh", "Last refresh", p["last-refresh"], kind: .fact)
        ])
        let data = Data((p["records"] ?? "").utf8)
        let events = try? JSONDecoder().decode([Event].self, from: data)
        var lines = [String]()
        let rows = (events ?? []).enumerated().map { i, event in
            let time = Date(timeIntervalSince1970: event.at / 1000).formatted(date: .abbreviated, time: .standard)
            lines.append("\(time) [\(event.at) ms]  \(event.kind): \(event.detail)")
            return Row("session-event-\(i)", event.kind, "\(event.detail)\n\(time)", kind: .event)
        }
        report = lines.joined(separator: "\n")
        let action = Row("copy-session-log", "Copy Log", nil, "doc.on.clipboard", kind: .action, enabled: !rows.isEmpty)
        if rows.isEmpty {
            let message = p["log-state"] == "ready" && events != nil ? "Nothing logged yet." : "The session log is unavailable."
            return [summary, Section("Log", [action], p["log-state"] == "loading" ? nil : message)]
        }
        return [summary, Section("Log", [action]), Section(nil, rows,
            "Lexy keeps the last 200 session events and the last 100 diagnostics on this device, through sign-outs. A refresh token shows only as the first six hex digits of its SHA-256.")]
    }

    func numberOfSections(in tableView: UITableView) -> Int { sections.count }
    func tableView(_ tableView: UITableView, numberOfRowsInSection section: Int) -> Int { sections[section].rows.count }
    func tableView(_ tableView: UITableView, titleForHeaderInSection section: Int) -> String? { sections[section].header }
    func tableView(_ tableView: UITableView, titleForFooterInSection section: Int) -> String? { sections[section].footer }

    // Implement both delegates so UIKit honors a zero height for the empty final section footer.
    // Returning nil keeps the system footer for sections with text.
    func tableView(_ tableView: UITableView, viewForFooterInSection section: Int) -> UIView? { nil }

    func tableView(_ tableView: UITableView, heightForFooterInSection section: Int) -> CGFloat {
        tableFooterView != nil && section == sections.count - 1 && sections[section].footer == nil ? 0 : UITableView.automaticDimension
    }

    func tableView(_ tableView: UITableView, cellForRowAt index: IndexPath) -> UITableViewCell {
        let row = sections[index.section].rows[index.row]
        if row.kind == .action {
            let cell = dequeueReusableCell(withIdentifier: "action") as? ActionCell ?? ActionCell(style: .default, reuseIdentifier: "action")
            cell.configure(row, book: book)
            return cell
        }
        let copy = row.kind == .fact || row.kind == .event
        let key = copy ? "copy" : "menu"
        let cell = dequeueReusableCell(withIdentifier: key) as? ListCell ?? ListCell(style: .default, reuseIdentifier: key)
        cell.accessibilityIdentifier = row.id
        cell.accessoryView = nil
        cell.accessoryType = .none
        cell.selectionStyle = row.enabled && !copy ? .default : .none
        var content = row.kind == .fact ? UIListContentConfiguration.valueCell() : .subtitleCell()
        content.text = row.title
        content.secondaryText = row.detail
        if row.kind == .fact {
            // UIKit collapses an empty subtitle. Reserve one line at the current text size.
            if (row.detail ?? "").isEmpty { content.secondaryText = "\u{00a0}" }
            content.prefersSideBySideTextAndSecondaryText = false
            content.secondaryTextProperties.numberOfLines = 0
        }
        content.image = row.symbol.flatMap { UIImage(systemName: $0) }
        content.imageProperties.tintColor = .tintColor
        content.secondaryTextProperties.color = .secondaryLabel
        switch row.kind {
        case .push: cell.accessoryType = .disclosureIndicator
        case .choice(let checked): cell.accessoryType = checked ? .checkmark : .none
        case .link: cell.accessoryView = UIImageView(image: UIImage(systemName: "arrow.up.right.square"))
        case .toggle(let on):
            let control = UISwitch()
            control.isOn = on
            control.accessibilityLabel = row.title
            control.accessibilityIdentifier = row.id
            control.addAction(UIAction { [weak self] action in
                guard let toggle = action.sender as? UISwitch else { return }
                self?.send?(row.id == "developer-mode" ? row.id : row.id + (toggle.isOn ? "-on" : "-off"))
            }, for: .valueChanged)
            cell.accessibilityIdentifier = nil
            cell.accessoryView = control
            cell.selectionStyle = .none
        case .fact, .event:
            cell.menu.report = row.kind == .fact ? row.detail ?? "" : [row.title, row.detail].compactMap { $0 }.joined(separator: "\n")
            cell.menu.press.isEnabled = !cell.menu.report.isEmpty
        case .prompt, .action: break
        }
        if row.id == "clear-maps" { content.textProperties.color = .systemRed }
        if !row.enabled { content.textProperties.color = .tertiaryLabel }
        cell.contentConfiguration = content
        return cell
    }

    func tableView(_ tableView: UITableView, willSelectRowAt index: IndexPath) -> IndexPath? {
        cellForRow(at: index)?.selectionStyle == UITableViewCell.SelectionStyle.none ? nil : index
    }

    func tableView(_ tableView: UITableView, didSelectRowAt index: IndexPath) {
        let row = sections[index.section].rows[index.row]
        deselectRow(at: index, animated: true)
        guard row.enabled else { return }
        switch row.kind {
        case .action where row.id == "sign-out":
            let alert = UIAlertController(title: "Sign Out?", message: "You’ll need to sign in again to access your vehicle.", preferredStyle: .alert)
            alert.addAction(UIAlertAction(title: "Sign Out", style: .destructive) { [weak self] _ in self?.send?("confirm-sign-out") })
            alert.addAction(UIAlertAction(title: "Cancel", style: .cancel))
            present(alert)
        case .prompt where row.id == "maps-app":
            if providers.isEmpty {
                let alert = UIAlertController(title: "No maps app installed", message: "Install Apple Maps, Google Maps, or Waze from the App Store to open your vehicle's location for directions.", preferredStyle: .alert)
                alert.addAction(UIAlertAction(title: "OK", style: .default))
                present(alert)
            } else {
                guard let cell = cellForRow(at: index) else { return }
                let alert = UIAlertController(title: "Open location in", message: nil, preferredStyle: .actionSheet)
                alert.popoverPresentationController?.sourceView = cell
                for provider in providers {
                    alert.addAction(UIAlertAction(title: provider.title, style: .default) { [weak self] _ in self?.send?(provider.id) })
                }
                alert.addAction(UIAlertAction(title: "Cancel", style: .cancel))
                present(alert)
            }
        case .push where row.id.hasPrefix("dev-"): send?("/settings/" + row.id.dropFirst("dev-".count))
        case .choice: send?(String(row.id.dropFirst("data-state-".count)))
        case .link:
            let page = row.id == "eas-home" ? "" : "/" + row.id.dropFirst("eas-".count)
            send?("https://expo.dev/accounts/ide/projects/lexy" + page)
        case .action where row.id == "copy-session-log": send?(report)
        default: send?(row.id)
        }
    }

    private func present(_ alert: UIAlertController) {
        var responder: UIResponder? = next
        while let current = responder {
            if let controller = current as? UIViewController {
                controller.present(alert, animated: true)
                return
            }
            responder = current.next
        }
    }
}

private final class ListCell: UITableViewCell {
    lazy var menu: CopyMenu = {
        let menu = CopyMenu()
        addInteraction(menu.interaction)
        addGestureRecognizer(menu.press)
        return menu
    }()
}

// The row remains the hit target. Move the same label and symbol clear of the hinge.
private final class ActionCell: UITableViewCell {
    private let label = UIButton(configuration: .plain())
    private lazy var centered = label.centerXAnchor.constraint(equalTo: contentView.centerXAnchor)
    private lazy var start = label.leadingAnchor.constraint(equalTo: contentView.layoutMarginsGuide.leadingAnchor)

    func configure(_ row: Row, book: Bool) {
        if label.superview == nil {
            label.isUserInteractionEnabled = false
            label.isAccessibilityElement = false
            label.translatesAutoresizingMaskIntoConstraints = false
            contentView.addSubview(label)
            NSLayoutConstraint.activate([
                label.topAnchor.constraint(equalTo: contentView.layoutMarginsGuide.topAnchor),
                label.bottomAnchor.constraint(equalTo: contentView.layoutMarginsGuide.bottomAnchor),
                label.trailingAnchor.constraint(lessThanOrEqualTo: contentView.layoutMarginsGuide.trailingAnchor)
            ])
        }
        var config = UIButton.Configuration.plain()
        config.title = row.title
        config.image = row.symbol.flatMap { UIImage(systemName: $0) }
        config.imagePadding = 8
        config.contentInsets = .zero
        if row.id == "sign-out" { config.baseForegroundColor = .systemRed }
        label.configuration = config
        label.isEnabled = row.enabled
        accessibilityIdentifier = row.id
        accessibilityLabel = row.title
        accessibilityTraits = row.enabled ? .button : [.button, .notEnabled]
        selectionStyle = row.enabled ? .default : .none
        align(book: book, animated: false)
    }

    func align(book: Bool, animated: Bool) {
        (book ? centered : start).isActive = false
        (book ? start : centered).isActive = true
        guard animated, !UIAccessibility.isReduceMotionEnabled else { return }
        UIView.animate(withDuration: 0.3, delay: 0, options: [.beginFromCurrentState, .allowUserInteraction]) {
            self.contentView.layoutIfNeeded()
        }
    }
}
