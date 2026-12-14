import Foundation
import SQLite3

@main
struct StorageCheck {
    static func main() throws {
        let files = FileManager.default
        let directory = files.temporaryDirectory.appending(path: UUID().uuidString)
        let support = directory.appending(path: "Application Support")
        let alias = directory.appending(path: "alias")
        try files.createDirectory(at: support, withIntermediateDirectories: true)
        defer { try? files.removeItem(at: directory) }
        try files.createSymbolicLink(at: alias, withDestinationURL: support)

        func request(_ operation: String, _ body: Any, in folder: URL) throws -> Data {
            let payload = try JSONSerialization.data(withJSONObject: body)
            return try LexyStorage.request(operation, payload, support: folder, identifier: "test")
        }

        _ = try request("database.write", [
            ["sql": "CREATE TABLE choices (key TEXT PRIMARY KEY, value TEXT NOT NULL)"],
            ["sql": "INSERT INTO choices VALUES ('developer', 'on')"],
        ], in: alias)
        let read = ["sql": "SELECT value FROM choices WHERE key = 'developer'"]
        for folder in [support, alias] {
            let data = try request("database.query", read, in: folder)
            let result = try JSONSerialization.jsonObject(with: data) as? [String: Any]
            precondition(result?["rows"] as? [[String]] == [["on"]], "Both paths must read the same saved choice")
        }

        // A link below Application Support must still be rejected
        let database = support.appending(path: "exact/test/data/lexy.db")
        let other = directory.appending(path: "other.db")
        try files.moveItem(at: database, to: other)
        try files.createSymbolicLink(at: database, withDestinationURL: other)
        do {
            _ = try request("database.query", read, in: alias)
            fatalError("SQLite followed a link at the database path")
        } catch let error as NSError where error.domain == "LexyStorage" && error.code == Int(SQLITE_CANTOPEN) {}
    }
}
