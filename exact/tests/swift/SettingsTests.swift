import Device
import UIKit
import XCTest

/// The settings pages as UIKit lists
@MainActor
final class SettingsTests: XCTestCase {
    private lazy var stage = Stage()
    private var sent: [String] = []
    private var page: ExactNativeInstance!
    private var list: UICollectionView { page.view as! UICollectionView }

    /// Opens a page as Exact does, on a stage tall enough for every row
    private func open(_ props: [String: String], onStage: Bool = true) throws {
        let events = ExactNativeEvents(emit: { [weak self] action, value in
            XCTAssertEqual(action, .controlchange)
            self?.sent.append(value)
        }, onIntrinsicSize: { _ in })
        page = try LexyModule.views["lexy-list"]!.create(module: LexyModule(context: ExactModuleContext()), props: props, events: events)
        list.frame = CGRect(x: 0, y: 0, width: Stage.width, height: 3000)
        if onStage {
            stage.root.view.addSubview(list)
        }
        list.layoutIfNeeded()
    }

    /// Changes the page during one of Exact's revisions
    private func set(_ props: [String: String]) throws {
        UIView.setAnimationsEnabled(false)
        try page.setProps(props)
        XCTAssertFalse(UIView.areAnimationsEnabled, "the rest of the revision would animate")
        UIView.setAnimationsEnabled(true)
        list.layoutIfNeeded()
    }

    private var paths: [IndexPath] {
        (0..<list.numberOfSections).flatMap { section in (0..<list.numberOfItems(inSection: section)).map { IndexPath(item: $0, section: section) } }
    }

    private func cell(_ id: String) throws -> UICollectionViewListCell {
        let cells = paths.compactMap { list.cellForItem(at: $0) as? UICollectionViewListCell }
        return try XCTUnwrap(cells.first { $0.accessibilityIdentifier == id || toggle(in: $0)?.accessibilityIdentifier == id }, "no \(id)")
    }

    private func toggle(in view: UIView) -> UISwitch? {
        view as? UISwitch ?? view.subviews.lazy.compactMap { self.toggle(in: $0) }.first
    }

    private func words(_ cell: UICollectionViewListCell) -> UIListContentConfiguration? {
        cell.contentConfiguration as? UIListContentConfiguration ?? cell.contentView.subviews.lazy.compactMap { ($0 as? UIListContentView)?.configuration as? UIListContentConfiguration }.first
    }

    /// Taps a row, if UIKit would let a person
    private func tap(_ id: String) throws {
        let path = try XCTUnwrap(list.indexPath(for: cell(id)))
        let delegate = list.delegate!
        XCTAssertEqual(delegate.collectionView!(list, shouldHighlightItemAt: path), delegate.collectionView!(list, shouldSelectItemAt: path))
        if delegate.collectionView!(list, shouldSelectItemAt: path) {
            delegate.collectionView!(list, didSelectItemAt: path)
        }
    }

    private var ids: [String] {
        paths.compactMap { list.cellForItem(at: $0) }.map { $0.accessibilityIdentifier ?? toggle(in: $0)?.accessibilityIdentifier ?? "?" }
    }

    private func headline(_ kind: String, _ section: Int) -> String? {
        let view = list.supplementaryView(forElementKind: kind, at: IndexPath(item: 0, section: section)) as? UICollectionViewListCell
        return (view?.contentConfiguration as? UIListContentConfiguration)?.text
    }

    // MARK: - Settings

    private let person = ["page": "settings", "vehicle-name": "My Lexus", "name-enabled": "true", "maps": "Waze", "version": "1.0.1", "framework": "Exact 3"]

    func testAPersonSeesTheirOwnSettings() throws {
        try open(person)
        XCTAssertEqual(ids, ["maps-app", "edit-name", "sign-out", "report-problem", "version", "built-with"])
        XCTAssertEqual(headline(UICollectionView.elementKindSectionHeader, 0), "Maps")
        XCTAssertEqual(headline(UICollectionView.elementKindSectionFooter, 0), "The app used to open your vehicle’s location for directions.")
        XCTAssertNil(headline(UICollectionView.elementKindSectionFooter, 2), "only the demo's account needs a word")
        XCTAssertEqual(words(try cell("maps-app"))?.secondaryText, "Waze")
        try tap("edit-name")
        try tap("report-problem")
        try tap("version")
        XCTAssertEqual(sent, ["edit-name", "report-problem"])
        // The demo without developer mode names its account, and cannot simulate errors
        try set(person.merging(["demo": "true"]) { $1 })
        XCTAssertEqual(ids.count, 6)
        XCTAssertEqual(headline(UICollectionView.elementKindSectionFooter, 2), "Signed in to the demo Lexus.")
        // The name waits for the car, and a sign-out for itself
        try set(person.merging(["name-enabled": "false", "signing-out": "true"]) { $1 })
        try tap("edit-name")
        try tap("sign-out")
        XCTAssertEqual(sent.count, 2)
        XCTAssertNil(stage.root.alert)
        XCTAssertEqual(try cell("sign-out").accessibilityTraits, [.button, .notEnabled])
        XCTAssertEqual(words(try cell("edit-name"))?.textProperties.color, .tertiaryLabel)
    }

    func testDeveloperToolsLeadToTheirPages() throws {
        try open(person.merging(["developer": "true", "demo": "true", "failures": "false", "device": "on this iPhone"]) { $1 })
        for tool in ["dev-updates", "dev-data-state", "dev-login", "dev-session", "dev-performance", "dev-eas"] {
            try tap(tool)
        }
        XCTAssertEqual(sent, ["/settings/updates", "/settings/data-state", "/settings/login", "/settings/session", "/settings/performance", "/settings/eas"])
        sent = []
        for id in ["developer-mode", "demo-failures"] {
            let toggle = try XCTUnwrap(toggle(in: cell(id)))
            XCTAssertEqual(toggle.isOn, id == "developer-mode")
            toggle.isOn.toggle()
            toggle.sendActions(for: .valueChanged)
        }
        XCTAssertEqual(sent, ["developer-mode-off", "demo-failures-on"])
        XCTAssertTrue(headline(UICollectionView.elementKindSectionFooter, 0)!.contains("hides Developer Tools and Try Demo on this iPhone."))
    }

    func testSigningOutAsksFirst() throws {
        try open(person)
        try tap("sign-out")
        XCTAssertEqual(stage.root.alert?.title, "Sign Out?")
        stage.root.press("Cancel")
        XCTAssertEqual(sent, [])
        try tap("sign-out")
        stage.root.press("Sign Out")
        XCTAssertEqual(sent, ["confirm-sign-out"])
    }

    func testOnlyInstalledMapsAppsAreOffered() throws {
        try open(person.merging(["apple": "true", "waze": "true"]) { $1 })
        try tap("maps-app")
        XCTAssertEqual(stage.root.alert?.actions.map(\.title), ["Apple Maps", "Waze", "Cancel"])
        stage.root.press("Waze")
        XCTAssertEqual(sent, ["waze"])
        try set(person)
        try tap("maps-app")
        XCTAssertEqual(stage.root.alert?.title, "No maps app installed")
    }

    // MARK: - The other pages

    func testDataStatesShowTheOneThatIsChosen() throws {
        try open(["page": "states", "selected-state": "loading", "provider": "waze"])
        let chosen = { try self.ids.filter { try !self.cell($0).accessories.isEmpty } }
        XCTAssertEqual(try chosen(), ["data-state-loading"])
        try tap("data-state-offline-empty")
        try tap("clear-maps")
        XCTAssertEqual(sent, ["offline-empty", "clear-maps"])
        XCTAssertEqual(words(try cell("clear-maps"))?.secondaryText, "Currently waze")
        try set(["page": "states", "selected-state": "live", "provider": ""])
        XCTAssertEqual(try chosen(), ["data-state-live"])
        try tap("clear-maps")
        XCTAssertEqual(sent.count, 2, "there is nothing to clear")
    }

    func testExpoServicesOpenTheProject() throws {
        try open(["page": "expo"])
        for id in ids { try tap(id) }
        XCTAssertEqual(sent, ["", "/observe", "/workflows", "/builds"].map { "https://expo.dev/accounts/ide/projects/lexy\($0)" })
    }

    private func session(_ records: String, isLoading: Bool = false) -> [String: String] {
        ["page": "session", "signed-in": "Yes", "expiry": "", "records": records, "log-loading": "\(isLoading)"]
    }

    private let log = #"[{"at": 1800000000000, "kind": "refreshed", "detail": "sent abc"}, {"at": 1799999000000, "kind": "signed in", "detail": "token abc"}]"#

    /// Exact turns UIKit's animations off while it changes its views, and the log's rows should not appear at once
    func testTheSessionLogComesInUnderItsButton() throws {
        try open(session("", isLoading: true))
        XCTAssertEqual(words(try cell("session-expires"))?.secondaryText, "\u{a0}", "a row without its value is shorter")
        XCTAssertNil(headline(UICollectionView.elementKindSectionFooter, 1))
        let summary = try cell("session-signed-in"), button = try cell("copy-session-log")
        try tap("copy-session-log")
        XCTAssertEqual(sent, [])
        try set(session(log).merging(["refreshes": "3"]) { $1 })
        XCTAssertTrue(try cell("session-signed-in") === summary, "the summary was made again")
        XCTAssertEqual(words(try cell("session-refreshes"))?.secondaryText, "3")
        XCTAssertTrue(try cell("copy-session-log") === button, "the button was made again")
        XCTAssertEqual(ids.suffix(2), ["session-event-0", "session-event-1"])
        XCTAssertNotNil(try cell("session-event-0").layer.animationKeys(), "the log came without a motion")
        XCTAssertTrue(words(try cell("session-event-0"))?.secondaryText?.contains("2027") == true)
        try tap("copy-session-log")
        XCTAssertTrue(sent[0].contains("[1800000000000.0 ms]  refreshed: sent abc\n") && sent[0].hasSuffix("signed in: token abc"), sent[0])
        // Repeated props leave the cells alone instead of re-decoding the log
        let firstEvent = try cell("session-event-0")
        try set(session(log).merging(["refreshes": "3"]) { $1 })
        XCTAssertTrue(try cell("session-event-0") === firstEvent)
    }

    func testTheSessionLogIsJustThereWithReduceMotionAndOffScreen() throws {
        for (isReduced, onStage) in [(true, true), (false, false)] {
            try open(session("", isLoading: true), onStage: onStage)
            Device.isReduceMotionEnabled = isReduced
            try set(session(log))
            XCTAssertNil(try cell("session-event-0").layer.animationKeys(), "Reduce Motion: \(isReduced), on screen: \(onStage)")
        }
    }

    func testASessionLogCanBeEmptyOrUnreadable() throws {
        try open(session("[]"), onStage: false)
        XCTAssertEqual(headline(UICollectionView.elementKindSectionFooter, 1), "Nothing logged yet.")
        try set(session(""))
        XCTAssertEqual(headline(UICollectionView.elementKindSectionFooter, 1), "The session log is unavailable.")
        try set(["page": "unknown"])
        XCTAssertEqual(list.numberOfSections, 0)
    }

    func testAnEventCanBeCopied() throws {
        try open(session(log))
        for (id, text) in [("session-signed-in", "Yes"), ("session-event-1", "signed in\ntoken abc")] {
            let cell = try cell(id)
            let menu = try XCTUnwrap(cell.interactions.compactMap { $0 as? UIEditMenuInteraction }.first?.delegate as? CopyMenu)
            XCTAssertTrue(menu.press.isEnabled && menu.report.hasPrefix(text), menu.report)
        }
        let empty = try XCTUnwrap(cell("session-expires").interactions.compactMap { $0 as? UIEditMenuInteraction }.first?.delegate as? CopyMenu)
        XCTAssertFalse(empty.press.isEnabled)
    }

    /// On an open iPhone Duo, the middle of the page is its hinge
    func testAnActionMovesOffTheHinge() throws {
        try open(person)
        let content = { try XCTUnwrap(self.cell("sign-out").contentView.subviews.first) }
        let row = try cell("sign-out").contentView.bounds
        XCTAssertEqual(try content().center.x, row.midX, accuracy: 0.5)
        XCTAssertLessThan(try content().frame.width, row.width / 2)
        try set(person.merging(["book": "true"]) { $1 })
        XCTAssertEqual(try content().frame, row)
        XCTAssertFalse(try (content().layer.animationKeys() ?? []).isEmpty, "it jumped as the Duo unfolded")
        // One that scrolls into view is there already
        try open(person.merging(["book": "true"]) { $1 })
        XCTAssertEqual(try content().frame, row)
    }
}
