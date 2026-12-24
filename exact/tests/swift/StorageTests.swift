import Device
import Foundation
@testable import LocalLexyHost
import SQLite3
import XCTest

/// What the host keeps: the database, the files of early builds, and the Keychain
final class StorageTests: XCTestCase {
    private var folder: URL!
    private var data: URL { folder.appending(path: "exact/test/data") }

    override func setUpWithError() throws {
        folder = FileManager.default.temporaryDirectory.appending(path: UUID().uuidString)
        try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
    }

    override func tearDownWithError() throws {
        try FileManager.default.removeItem(at: folder)
    }

    private func request(_ operation: String, _ payload: Data, in support: URL? = nil) throws -> Data {
        try LexyStorage.request(operation, payload, support: support ?? folder, identifier: "test")
    }

    @discardableResult
    private func write(_ commands: [[String: Any]], in support: URL? = nil) throws -> Data {
        try request("database.write", JSONSerialization.data(withJSONObject: commands), in: support)
    }

    private func query(_ sql: String, _ params: [Any] = [], in support: URL? = nil) throws -> [[Any]] {
        let reply = try request("database.query", JSONSerialization.data(withJSONObject: ["sql": sql, "params": params]), in: support)
        return (try JSONSerialization.jsonObject(with: reply) as! [String: Any])["rows"] as! [[Any]]
    }

    private func assertRefused(_ work: @autoclosure () throws -> some Any, _ status: Int32? = nil, file: StaticString = #filePath, line: UInt = #line) {
        XCTAssertThrowsError(try work(), file: file, line: line) { error in
            XCTAssertEqual((error as NSError).domain, "LexyStorage", file: file, line: line)
            if let status {
                XCTAssertEqual((error as NSError).code, Int(status), file: file, line: line)
            }
        }
    }

    // MARK: - The database

    func testValuesComeBackAsTheyWereWritten() throws {
        try write([
            ["sql": "CREATE TABLE cars (vin TEXT, miles REAL, doors INTEGER, name TEXT)"],
            ["sql": "INSERT INTO cars VALUES (?, ?, ?, ?)", "params": ["Hood’s é", 12482.5, 4, NSNull()]],
        ])
        let row = try query("SELECT vin, miles, doors, name, coalesce(name, ?) FROM cars WHERE miles > ?", ["none", 1])[0]
        XCTAssertEqual(row as NSArray, ["Hood’s é", 12482.5, 4, NSNull(), "none"] as NSArray)
        try write([["sql": "INSERT INTO cars (vin) VALUES (x'00ff')"]])
        assertRefused(try query("SELECT vin FROM cars"))
    }

    func testAWriteThatFailsChangesNothing() throws {
        try write([["sql": "CREATE TABLE choices (key TEXT PRIMARY KEY)"], ["sql": "INSERT INTO choices VALUES ('maps')"]])
        assertRefused(try write([["sql": "DELETE FROM choices"], ["sql": "INSERT INTO choices VALUES ('a')"], ["sql": "INSERT INTO choices VALUES ('a')"]]), SQLITE_CONSTRAINT)
        XCTAssertEqual(try query("SELECT key FROM choices") as NSArray, [["maps"]] as NSArray)
        // Another write is waiting for the first, not for a transaction left open
        try write([["sql": "DELETE FROM choices"]])
        XCTAssertTrue(try query("SELECT key FROM choices").isEmpty)
    }

    func testOnlyTheAppsOwnKindsOfStatementsRun() throws {
        try write([["sql": "CREATE TABLE choices (key TEXT PRIMARY KEY)"], ["sql": "PRAGMA user_version = 3"]])
        XCTAssertEqual(try query("PRAGMA user_version") as NSArray, [[3]] as NSArray)
        for sql in [
            "COMMIT", "SAVEPOINT a", "CREATE INDEX by_key ON choices (key)", "ATTACH DATABASE ':memory:' AS other", "DROP TABLE choices", "ALTER TABLE choices ADD COLUMN value", "PRAGMA journal_mode = OFF", "PRAGMA query_only = ON",
            "CREATE TRIGGER t AFTER INSERT ON choices BEGIN DELETE FROM choices; END", "CREATE VIEW v AS SELECT 1", "INSERT INTO choices VALUES (load_extension('a'))",
            "INSERT INTO choices VALUES (hex('a'))", "DELETE FROM choices; DELETE FROM choices", "DELETE FROM choices\0", "", "INSERT INTO choices VALUES (?)",
            "SELECT key FROM choices UNION SELECT 1",
        ] {
            assertRefused(try write([["sql": sql]]))
        }
        for sql in ["DELETE FROM choices", "INSERT INTO choices VALUES ('a')", "PRAGMA user_version = 4", "SELECT sqlite_version()", "PRAGMA journal_mode", "SELECT ?"] {
            assertRefused(try query(sql))
        }
        for (operation, payload) in [("database.query", "[]"), ("database.write", #"{"sql": "SELECT 1"}"#), ("database.write", #"[{"sql": 1}]"#), ("database.write", #"[{"sql": "INSERT INTO choices VALUES (?)", "params": [[]]}]"#), ("database.drop", "[]")] {
            assertRefused(try request(operation, Data(payload.utf8)))
        }
        XCTAssertTrue(try query("SELECT key FROM choices").isEmpty)
    }

    /// The system's own folder is behind a link, and SQLite follows none in the path that it is given
    func testALinkIsFollowedOnlyAboveTheAppsFolder() throws {
        let alias = folder.appending(path: "alias"), support = folder.appending(path: "Application Support")
        try FileManager.default.createDirectory(at: support, withIntermediateDirectories: true)
        try FileManager.default.createSymbolicLink(at: alias, withDestinationURL: support)
        try write([["sql": "CREATE TABLE choices (key TEXT)"], ["sql": "INSERT INTO choices VALUES ('maps')"]], in: alias)
        XCTAssertEqual(try query("SELECT key FROM choices", in: support) as NSArray, [["maps"]] as NSArray)
        let database = support.appending(path: "exact/test/data/lexy.db"), other = folder.appending(path: "other.db")
        try FileManager.default.moveItem(at: database, to: other)
        try FileManager.default.createSymbolicLink(at: database, withDestinationURL: other)
        assertRefused(try query("SELECT key FROM choices", in: alias), SQLITE_CANTOPEN)
        assertRefused(try query("SELECT 1", in: folder.appending(path: "missing")), SQLITE_CANTOPEN)
    }

    // MARK: - The files of early builds

    func testTheFilesOfEarlyBuildsAreReadAndRemoved() throws {
        let list = { try JSONDecoder().decode([String].self, from: self.request("legacy.list", Data("app:/data/lexy".utf8))) }
        XCTAssertEqual(try list(), [])
        let early = data.appending(path: "lexy"), garage = Data("app:/data/lexy/garage.json".utf8)
        try FileManager.default.createDirectory(at: early, withIntermediateDirectories: true)
        try Data("{}".utf8).write(to: early.appending(path: "garage.json"))
        try Data("{}".utf8).write(to: early.appending(path: "other.json"))
        XCTAssertEqual(try list().sorted(), ["garage.json", "other.json"])
        XCTAssertEqual(try JSONDecoder().decode([UInt8].self, from: request("legacy.read", garage)), Array("{}".utf8))
        for path in ["app:/data/lexy/other.json", "app:/data/lexy/../lexy.db", "app:/data/other", "/etc/hosts"] {
            for operation in ["legacy.read", "legacy.remove", "legacy.list"] {
                assertRefused(try request(operation, Data(path.utf8)))
            }
        }
        assertRefused(try request("legacy.write", garage))
        _ = try request("legacy.remove", garage)
        XCTAssertEqual(try list(), ["other.json"])
        // Neither a file nor the folder may be a link
        try FileManager.default.createSymbolicLink(at: early.appending(path: "garage.json"), withDestinationURL: early.appending(path: "other.json"))
        assertRefused(try request("legacy.read", garage))
        let moved = folder.appending(path: "moved")
        try FileManager.default.moveItem(at: early, to: moved)
        try FileManager.default.createSymbolicLink(at: early, withDestinationURL: moved)
        assertRefused(try list())
    }

    // MARK: - The Keychain

    private func secret(_ operation: String, _ name: String, _ value: String? = nil) throws {
        let reply = try LexySecrets.request("secret.\(operation)", JSONEncoder().encode(["name": name, "value": value].compactMapValues { $0 }))
        XCTAssertTrue(reply.isEmpty)
    }

    func testASecretIsWrittenReadAndForgotten() throws {
        Device.keychain = Keychain()
        defer { Device.keychain = Keychain() }
        XCTAssertNil(try LexySecrets.read("lexy.lexus"))
        try secret("set", "lexy.lexus", "first")
        // A background refresh can run before the person has unlocked the phone again, and no backup takes the item along
        XCTAssertEqual(Device.keychain.items["lexy.lexus"]?.accessible, kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly as String)
        try secret("set", "lexy.lexus", "second")
        XCTAssertEqual(try LexySecrets.read("lexy.lexus"), "second")
        XCTAssertTrue(hasLexusSession())
        try secret("set", "lexy.demo", "1")
        XCTAssertFalse(hasLexusSession(), "the demo has no session with Lexus")
        try secret("forget", "lexy.lexus")
        try secret("forget", "lexy.lexus")
        XCTAssertNil(try LexySecrets.read("lexy.lexus"))
    }

    func testAKeychainThatRefusesSaysSo() throws {
        Device.keychain = Keychain(["lexy.lexus": "session"])
        defer { Device.keychain = Keychain() }
        for (operation, name, value) in [("set", "other", "value"), ("set", "lexy.lexus", nil), ("read", "lexy.lexus", nil)] as [(String, String, String?)] {
            XCTAssertThrowsError(try secret(operation, name, value)) { XCTAssertEqual(($0 as NSError).code, Int(errSecParam)) }
        }
        Device.keychain.items["lexy.maps"] = .init(value: Data([0xff]))
        XCTAssertThrowsError(try LexySecrets.read("lexy.maps")) { XCTAssertEqual(($0 as NSError).code, Int(errSecDecode)) }
        Device.keychain.failure = errSecInteractionNotAllowed
        XCTAssertThrowsError(try secret("set", "lexy.lexus", "new"))
        XCTAssertThrowsError(try secret("forget", "lexy.lexus"))
        XCTAssertFalse(hasLexusSession())
        // One item that cannot be read fails only what needs it
        let entries = LexySecrets.readAll()
        XCTAssertTrue(entries.allSatisfy { $0.value == nil && $0.error!.contains("(\(errSecInteractionNotAllowed))") })
        Device.keychain.failure = nil
        XCTAssertEqual(try LexySecrets.read("lexy.lexus"), "session")
    }
}
