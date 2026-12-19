import UIKit

// Exact owns navigation and application state. UIKit owns section layout,
// accessories, selection and the lifetime of cells on screen.
@MainActor
final class SettingsList: ExactNativeInstance {
    private let list = SettingsCollection()
    override var view: ExactNativeView { list }

    init(props: [String: String], events: ExactNativeEvents) {
        super.init(events: events)
        list.send = { [weak self] in self?.events.change($0) }
        list.apply(props)
        events.load()
    }

    override func setProps(_ props: [String: String]) throws {
        list.apply(props)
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

private final class SettingsCollection: UICollectionView, UICollectionViewDataSource, UICollectionViewDelegate {
    var send: ((String) -> Void)?
    private var sections: [Section] = []
    private var book = false
    private var report = ""
    private var providers: [(id: String, title: String)] = []

    private lazy var actionRegistration = UICollectionView.CellRegistration<ActionCell, Row> { [weak self] cell, _, row in
        cell.configure(row, book: self?.book ?? false)
    }

    private lazy var menuRegistration = UICollectionView.CellRegistration<UICollectionViewListCell, Row> { [weak self] cell, _, row in
        self?.configure(cell, row: row)
    }

    private lazy var copyRegistration = UICollectionView.CellRegistration<CopyCell, Row> { [weak self] cell, _, row in
        self?.configure(cell, row: row)
        cell.menu.report = row.kind == .fact ? row.detail ?? "" : [row.title, row.detail].compactMap { $0 }.joined(separator: "\n")
        cell.menu.press.isEnabled = !cell.menu.report.isEmpty
    }

    private lazy var headerRegistration = UICollectionView.SupplementaryRegistration<UICollectionViewListCell>(
        elementKind: UICollectionView.elementKindSectionHeader
    ) { [weak self] view, _, indexPath in
        var content = UIListContentConfiguration.header()
        content.text = self?.sections[indexPath.section].header
        view.contentConfiguration = content
    }

    private lazy var footerRegistration = UICollectionView.SupplementaryRegistration<UICollectionViewListCell>(
        elementKind: UICollectionView.elementKindSectionFooter
    ) { [weak self] view, _, indexPath in
        var content = UIListContentConfiguration.footer()
        content.text = self?.sections[indexPath.section].footer
        view.contentConfiguration = content
    }

    init() {
        super.init(frame: .zero, collectionViewLayout: UICollectionViewLayout())
        collectionViewLayout = UICollectionViewCompositionalLayout { [weak self] sectionIndex, environment in
            var config = UICollectionLayoutListConfiguration(appearance: .insetGrouped)
            if let sections = self?.sections, sectionIndex < sections.count {
                config.headerMode = sections[sectionIndex].header != nil ? .supplementary : .none
                config.footerMode = sections[sectionIndex].footer != nil ? .supplementary : .none
            }
            return NSCollectionLayoutSection.list(using: config, layoutEnvironment: environment)
        }
        dataSource = self
        delegate = self
        backgroundColor = .systemGroupedBackground
        alwaysBounceVertical = true
        // UIKit refuses a registration created inside a data source call
        _ = (actionRegistration, menuRegistration, copyRegistration, headerRegistration, footerRegistration)
    }

    @available(*, unavailable)
    required init?(coder: NSCoder) {
        fatalError("init(coder:) has not been implemented")
    }

    func apply(_ props: [String: String]) {
        let wasBook = book
        book = props["book"] == "yes"
        let next: [Section]
        switch props["page"] {
        case "settings": next = settings(props)
        case "states": next = states(props)
        case "expo": next = dashboard
        case "session": next = session(props)
        default: return
        }
        let animated = window != nil && !UIAccessibility.isReduceMotionEnabled
        let enabled = UIView.areAnimationsEnabled
        if animated { UIView.setAnimationsEnabled(true) }
        defer { UIView.setAnimationsEnabled(enabled) }
        if next != sections {
            if animated, props["page"] == "session", sections.count == 2, next.count == 3,
               sections[1].footer == next[1].footer {
                // The summary and Copy Log stay in place as the log arrives
                performBatchUpdates {
                    sections = next
                    let visible = indexPathsForVisibleItems.filter { $0.section < 2 }
                    if !visible.isEmpty { reconfigureItems(at: visible) }
                    insertSections(IndexSet(integer: 2))
                }
            } else {
                sections = next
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

    private func configure(_ cell: UICollectionViewListCell, row: Row) {
        cell.accessibilityIdentifier = row.id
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
        case .push:
            cell.accessories = [.disclosureIndicator()]
        case .choice(let checked):
            cell.accessories = checked ? [.checkmark()] : []
        case .link:
            let icon = UIImageView(image: UIImage(systemName: "arrow.up.right.square"))
            cell.accessories = [.customView(configuration: .init(customView: icon, placement: .trailing(), tintColor: .tintColor))]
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
            cell.accessories = [.customView(configuration: .init(customView: control, placement: .trailing()))]
        case .fact, .event, .prompt, .action:
            cell.accessories = []
        }
        if row.id == "clear-maps" { content.textProperties.color = .systemRed }
        if !row.enabled { content.textProperties.color = .tertiaryLabel }
        cell.contentConfiguration = content
    }

    private func isSelectable(_ row: Row) -> Bool {
        guard row.enabled else { return false }
        switch row.kind {
        case .toggle, .fact, .event: return false
        case .push, .prompt, .link, .choice, .action: return true
        }
    }

    func numberOfSections(in collectionView: UICollectionView) -> Int { sections.count }

    func collectionView(_ collectionView: UICollectionView, numberOfItemsInSection section: Int) -> Int {
        sections[section].rows.count
    }

    func collectionView(_ collectionView: UICollectionView, cellForItemAt indexPath: IndexPath) -> UICollectionViewCell {
        let row = sections[indexPath.section].rows[indexPath.item]
        switch row.kind {
        case .action:
            return dequeueConfiguredReusableCell(using: actionRegistration, for: indexPath, item: row)
        case .fact, .event:
            return dequeueConfiguredReusableCell(using: copyRegistration, for: indexPath, item: row)
        case .push, .prompt, .link, .toggle, .choice:
            return dequeueConfiguredReusableCell(using: menuRegistration, for: indexPath, item: row)
        }
    }

    func collectionView(_ collectionView: UICollectionView, viewForSupplementaryElementOfKind kind: String,
                        at indexPath: IndexPath) -> UICollectionReusableView {
        if kind == UICollectionView.elementKindSectionHeader {
            return dequeueConfiguredReusableSupplementary(using: headerRegistration, for: indexPath)
        }
        return dequeueConfiguredReusableSupplementary(using: footerRegistration, for: indexPath)
    }

    func collectionView(_ collectionView: UICollectionView, shouldHighlightItemAt indexPath: IndexPath) -> Bool {
        isSelectable(sections[indexPath.section].rows[indexPath.item])
    }

    func collectionView(_ collectionView: UICollectionView, shouldSelectItemAt indexPath: IndexPath) -> Bool {
        isSelectable(sections[indexPath.section].rows[indexPath.item])
    }

    func collectionView(_ collectionView: UICollectionView, didSelectItemAt indexPath: IndexPath) {
        let row = sections[indexPath.section].rows[indexPath.item]
        deselectItem(at: indexPath, animated: true)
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
                guard let cell = cellForItem(at: indexPath) else { return }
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

private final class CopyCell: UICollectionViewListCell {
    lazy var menu: CopyMenu = {
        let menu = CopyMenu()
        addInteraction(menu.interaction)
        addGestureRecognizer(menu.press)
        return menu
    }()
}

// The row remains the hit target. Move the same label and symbol clear of the hinge.
private final class ActionCell: UICollectionViewListCell {
    private let item = UIListContentView(configuration: .cell())
    private lazy var centered = item.centerXAnchor.constraint(equalTo: contentView.centerXAnchor)
    private lazy var start = item.leadingAnchor.constraint(equalTo: contentView.leadingAnchor)
    private lazy var end = item.trailingAnchor.constraint(equalTo: contentView.trailingAnchor)

    func configure(_ row: Row, book: Bool) {
        if item.superview == nil {
            item.isUserInteractionEnabled = false
            item.isAccessibilityElement = false
            item.translatesAutoresizingMaskIntoConstraints = false
            contentView.addSubview(item)
            NSLayoutConstraint.activate([
                item.topAnchor.constraint(equalTo: contentView.topAnchor),
                item.bottomAnchor.constraint(equalTo: contentView.bottomAnchor),
                item.leadingAnchor.constraint(greaterThanOrEqualTo: contentView.leadingAnchor),
                item.trailingAnchor.constraint(lessThanOrEqualTo: contentView.trailingAnchor)
            ])
        }
        var config = defaultContentConfiguration().updated(for: configurationState)
        config.text = row.title
        config.image = row.symbol.flatMap { UIImage(systemName: $0) }
        let color: UIColor = !row.enabled ? .tertiaryLabel : (row.id == "sign-out" ? .systemRed : .tintColor)
        config.textProperties.color = color
        config.imageProperties.tintColor = color
        item.configuration = config
        isAccessibilityElement = true
        accessibilityIdentifier = row.id
        accessibilityLabel = row.title
        accessibilityTraits = row.enabled ? .button : [.button, .notEnabled]
        align(book: book, animated: false)
    }

    func align(book: Bool, animated: Bool) {
        if book {
            centered.isActive = false
            NSLayoutConstraint.activate([start, end])
        } else {
            NSLayoutConstraint.deactivate([start, end])
            centered.isActive = true
        }
        guard animated, !UIAccessibility.isReduceMotionEnabled else { return }
        UIView.animate(withDuration: 0.3, delay: 0, options: [.beginFromCurrentState, .allowUserInteraction]) {
            self.contentView.layoutIfNeeded()
        }
    }
}
