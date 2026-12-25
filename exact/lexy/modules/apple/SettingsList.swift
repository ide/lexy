import UIKit

/// A settings page. Exact owns navigation and the app's state, and UIKit owns the layout of the sections, their accessories,
/// the selection, and the lives of the cells on screen.
@MainActor
final class SettingsList: ExactNativeInstance {
    private let list: SettingsCollection
    override var view: ExactNativeView { list }

    init(props: [String: String], events: ExactNativeEvents) {
        list = SettingsCollection(events)
        super.init(events: events)
        list.show(props)
    }

    override func setProps(_ props: [String: String]) throws {
        list.show(props)
    }
}

private final class SettingsCollection: UICollectionView, UICollectionViewDataSource, UICollectionViewDelegate {
    private let events: ExactNativeEvents
    private var props: [String: String] = [:]
    private var sections: [SettingsSection] = []
    private var isBook: Bool { props["book"] == "true" }

    private lazy var actionRegistration = CellRegistration<ActionCell, SettingsRow> { [weak self] cell, _, row in
        cell.show(row, isBook: self?.isBook ?? false)
    }

    private lazy var menuRegistration = CellRegistration<UICollectionViewListCell, SettingsRow> { [weak self] cell, _, row in
        self?.configure(cell, row)
    }

    private lazy var copyRegistration = CellRegistration<CopyCell, SettingsRow> { [weak self] cell, _, row in
        self?.configure(cell, row)
        let lines = row.kind == .fact ? [row.detail] : [row.title, row.detail]
        cell.menu.report = lines.compactMap { $0 }.joined(separator: "\n")
        cell.menu.press.isEnabled = !cell.menu.report.isEmpty
    }

    private lazy var headerRegistration = SupplementaryRegistration<UICollectionViewListCell>(
        elementKind: UICollectionView.elementKindSectionHeader
    ) { [weak self] view, _, indexPath in
        var content = UIListContentConfiguration.header()
        content.text = self?.sections[indexPath.section].header
        view.contentConfiguration = content
    }

    private lazy var footerRegistration = SupplementaryRegistration<UICollectionViewListCell>(
        elementKind: UICollectionView.elementKindSectionFooter
    ) { [weak self] view, _, indexPath in
        var content = UIListContentConfiguration.footer()
        content.text = self?.sections[indexPath.section].footer
        view.contentConfiguration = content
    }

    init(_ events: ExactNativeEvents) {
        self.events = events
        super.init(frame: .zero, collectionViewLayout: UICollectionViewLayout())
        collectionViewLayout = UICollectionViewCompositionalLayout { [weak self] index, environment in
            var list = UICollectionLayoutListConfiguration(appearance: .insetGrouped)
            // UIKit can ask about a section that a smaller page no longer has
            if let sections = self?.sections, sections.indices.contains(index) {
                list.headerMode = sections[index].header != nil ? .supplementary : .none
                list.footerMode = sections[index].footer != nil ? .supplementary : .none
            }
            return NSCollectionLayoutSection.list(using: list, layoutEnvironment: environment)
        }
        dataSource = self
        delegate = self
        backgroundColor = .systemGroupedBackground
        alwaysBounceVertical = true
        // UIKit refuses a registration that is created while it asks for a cell
        _ = (actionRegistration, menuRegistration, copyRegistration, headerRegistration, footerRegistration)
    }

    required init?(coder: NSCoder) { nil }

    func show(_ props: [String: String]) {
        guard props != self.props else { return }
        let wasBook = isBook
        self.props = props
        let next = SettingsPages.sections(props)
        // Exact turns UIKit's animations off while it changes its views
        let isAnimated = window != nil && !UIAccessibility.isReduceMotionEnabled, wereEnabled = UIView.areAnimationsEnabled
        if isAnimated {
            UIView.setAnimationsEnabled(true)
        }
        defer { UIView.setAnimationsEnabled(wereEnabled) }
        if isAnimated, sections.count == 2, next.count == 3, sections[1].footer == next[1].footer {
            // The session log arrived. Keep its summary and Copy Log in place.
            performBatchUpdates {
                sections = next
                let visible = indexPathsForVisibleItems.filter { $0.section < 2 }
                if !visible.isEmpty {
                    reconfigureItems(at: visible)
                }
                insertSections(IndexSet(integer: 2))
            }
        } else if next != sections {
            sections = next
            reloadData()
        }
        if isBook != wasBook {
            for case let cell as ActionCell in visibleCells {
                cell.align(isBook: isBook, isAnimated: true)
            }
        }
    }

    // MARK: - Cells

    func numberOfSections(in collectionView: UICollectionView) -> Int { sections.count }

    func collectionView(_ collectionView: UICollectionView, numberOfItemsInSection section: Int) -> Int {
        sections[section].rows.count
    }

    func collectionView(_ collectionView: UICollectionView, cellForItemAt indexPath: IndexPath) -> UICollectionViewCell {
        let row = row(at: indexPath)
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
        let isHeader = kind == UICollectionView.elementKindSectionHeader
        return dequeueConfiguredReusableSupplementary(using: isHeader ? headerRegistration : footerRegistration, for: indexPath)
    }

    private func row(at indexPath: IndexPath) -> SettingsRow {
        sections[indexPath.section].rows[indexPath.item]
    }

    private func configure(_ cell: UICollectionViewListCell, _ row: SettingsRow) {
        var content = row.kind == .fact ? UIListContentConfiguration.valueCell() : .subtitleCell()
        content.text = row.title
        content.secondaryText = row.detail
        content.secondaryTextProperties.color = .secondaryLabel
        if row.kind == .fact {
            // Keep the height of a line while there is no value, as UIKit drops an empty one
            if (row.detail ?? "").isEmpty {
                content.secondaryText = "\u{00a0}"
            }
            content.prefersSideBySideTextAndSecondaryText = false
            content.secondaryTextProperties.numberOfLines = 0
        }
        content.image = row.symbol.flatMap { UIImage(systemName: $0) }
        content.imageProperties.tintColor = .tintColor
        if row.id == "clear-maps" { content.textProperties.color = .systemRed }
        if !row.isEnabled { content.textProperties.color = .tertiaryLabel }
        cell.contentConfiguration = content
        cell.accessibilityIdentifier = row.id
        switch row.kind {
        case .push:
            cell.accessories = [.disclosureIndicator()]
        case .choice(let isChosen):
            cell.accessories = isChosen ? [.checkmark()] : []
        case .link:
            let icon = UIImageView(image: UIImage(systemName: "arrow.up.right.square"))
            cell.accessories = [.customView(configuration: .init(customView: icon, placement: .trailing(), tintColor: .tintColor))]
        case .toggle(let isOn):
            let control = UISwitch()
            control.isOn = isOn
            control.accessibilityLabel = row.title
            control.accessibilityIdentifier = row.id
            control.addAction(UIAction { [events] action in
                guard let control = action.sender as? UISwitch else { return }
                events.change(row.id + (control.isOn ? "-on" : "-off"))
            }, for: .valueChanged)
            cell.accessibilityIdentifier = nil
            cell.accessories = [.customView(configuration: .init(customView: control, placement: .trailing()))]
        case .prompt, .action, .fact, .event:
            cell.accessories = []
        }
    }

    // MARK: - Selection

    func collectionView(_ collectionView: UICollectionView, shouldHighlightItemAt indexPath: IndexPath) -> Bool {
        row(at: indexPath).isSelectable
    }

    func collectionView(_ collectionView: UICollectionView, shouldSelectItemAt indexPath: IndexPath) -> Bool {
        row(at: indexPath).isSelectable
    }

    func collectionView(_ collectionView: UICollectionView, didSelectItemAt indexPath: IndexPath) {
        deselectItem(at: indexPath, animated: true)
        let row = row(at: indexPath)
        switch row.id {
        case "sign-out": confirmSignOut()
        case "maps-app": chooseMapsApp(from: cellForItem(at: indexPath))
        default: events.change(row.message)
        }
    }

    private func confirmSignOut() {
        let alert = UIAlertController(title: "Sign Out?", message: "You’ll need to sign in again to access your vehicle.", preferredStyle: .alert)
        alert.addAction(UIAlertAction(title: "Sign Out", style: .destructive) { [events] _ in events.change("confirm-sign-out") })
        alert.addAction(UIAlertAction(title: "Cancel", style: .cancel))
        owner?.present(alert, animated: true)
    }

    private func chooseMapsApp(from cell: UICollectionViewCell?) {
        let apps = [("apple", "Apple Maps"), ("google", "Google Maps"), ("waze", "Waze")].filter { props[$0.0] == "true" }
        let alert: UIAlertController
        if apps.isEmpty {
            alert = UIAlertController(title: "No maps app installed", message: "Install Apple Maps, Google Maps, or Waze from the App Store to open your vehicle's location for directions.", preferredStyle: .alert)
            alert.addAction(UIAlertAction(title: "OK", style: .default))
        } else {
            alert = UIAlertController(title: "Open location in", message: nil, preferredStyle: .actionSheet)
            alert.popoverPresentationController?.sourceView = cell
            for (id, title) in apps {
                alert.addAction(UIAlertAction(title: title, style: .default) { [events] _ in events.change(id) })
            }
            alert.addAction(UIAlertAction(title: "Cancel", style: .cancel))
        }
        owner?.present(alert, animated: true)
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

/// A row that acts at once, with its words in the middle of it. On an open iPhone Duo they move to its start, off the hinge.
private final class ActionCell: UICollectionViewListCell {
    private let words = UIListContentView(configuration: .cell())
    private lazy var middle = [words.centerXAnchor.constraint(equalTo: contentView.centerXAnchor)]
    private lazy var sides = [
        words.leadingAnchor.constraint(equalTo: contentView.leadingAnchor),
        words.trailingAnchor.constraint(equalTo: contentView.trailingAnchor),
    ]

    override init(frame: CGRect) {
        super.init(frame: frame)
        isAccessibilityElement = true
        words.isUserInteractionEnabled = false
        words.isAccessibilityElement = false
        words.translatesAutoresizingMaskIntoConstraints = false
        contentView.addSubview(words)
        NSLayoutConstraint.activate([
            words.topAnchor.constraint(equalTo: contentView.topAnchor),
            words.bottomAnchor.constraint(equalTo: contentView.bottomAnchor),
            words.leadingAnchor.constraint(greaterThanOrEqualTo: contentView.leadingAnchor),
            words.trailingAnchor.constraint(lessThanOrEqualTo: contentView.trailingAnchor),
        ])
    }

    required init?(coder: NSCoder) { nil }

    func show(_ row: SettingsRow, isBook: Bool) {
        let color: UIColor = !row.isEnabled ? .tertiaryLabel : row.id == "sign-out" ? .systemRed : .tintColor
        var content = defaultContentConfiguration().updated(for: configurationState)
        content.text = row.title
        content.textProperties.color = color
        content.image = row.symbol.flatMap { UIImage(systemName: $0) }
        content.imageProperties.tintColor = color
        words.configuration = content
        accessibilityIdentifier = row.id
        accessibilityLabel = row.title
        accessibilityTraits = row.isEnabled ? .button : [.button, .notEnabled]
        align(isBook: isBook, isAnimated: false)
    }

    func align(isBook: Bool, isAnimated: Bool) {
        NSLayoutConstraint.deactivate(isBook ? middle : sides)
        NSLayoutConstraint.activate(isBook ? sides : middle)
        guard isAnimated, !UIAccessibility.isReduceMotionEnabled else { return }
        UIView.animate(withDuration: 0.3, delay: 0, options: [.beginFromCurrentState, .allowUserInteraction]) {
            self.contentView.layoutIfNeeded()
        }
    }
}
