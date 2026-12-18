import Foundation
import SQLite3

enum LexyStorage {
    static func request(_ operation: String, _ payload: Data) throws -> Data {
        guard let identifier = Bundle.main.bundleIdentifier else { throw failure() }
        let support = try FileManager.default.url(for: .applicationSupportDirectory, in: .userDomainMask,
                                                  appropriateFor: nil, create: true)
        return try request(operation, payload, support: support, identifier: identifier)
    }

    static func request(_ operation: String, _ payload: Data, support: URL, identifier: String) throws -> Data {
        // SQLite checks every component with NOFOLLOW. Resolve only the system directory
        // because Foundation can shorten /private/var back to /var even after resolving links.
        guard let path = realpath(support.path, nil) else { throw failure(SQLITE_CANTOPEN) }
        defer { free(path) }
        let root = URL(fileURLWithFileSystemRepresentation: path, isDirectory: true, relativeTo: nil)
            .appending(path: "exact").appending(path: identifier).appending(path: "data")
        let manager = FileManager.default
        try manager.createDirectory(at: root, withIntermediateDirectories: true)
        if operation.hasPrefix("legacy.") {
            return try legacy(operation, payload, root.appending(path: "lexy"))
        }
        guard operation == "database.query" || operation == "database.write" else { throw failure() }
        var handle: OpaquePointer?
        let status = sqlite3_open_v2(root.appending(path: "lexy.db").path, &handle,
                                     SQLITE_OPEN_READWRITE | SQLITE_OPEN_CREATE | SQLITE_OPEN_NOFOLLOW, nil)
        defer { sqlite3_close(handle) }
        guard status == SQLITE_OK, let db = handle else { throw failure(status) }
        sqlite3_busy_timeout(db, 2000)

        // Only Lexy's main database is accessible. Deny attachment, extensions and schema changes
        // outside creation of the cache tables. The host owns the transaction boundary.
        let body = try JSONSerialization.jsonObject(with: payload)
        if let query = body as? [String: Any], operation == "database.query" {
            return try statement(db, query, read: true)
        }
        guard let commands = body as? [[String: Any]], operation == "database.write" else { throw failure() }
        try control(db, "BEGIN IMMEDIATE")
        do {
            for command in commands { _ = try statement(db, command, read: false) }
            try control(db, "COMMIT")
        } catch {
            try? control(db, "ROLLBACK")
            throw error
        }
        return Data()
    }

    private static func control(_ db: OpaquePointer, _ sql: String) throws {
        let status = sqlite3_exec(db, sql, nil, nil, nil)
        guard status == SQLITE_OK else { throw failure(status) }
    }

    private static func statement(_ db: OpaquePointer, _ command: [String: Any], read: Bool) throws -> Data {
        guard let sql = command["sql"] as? String, !sql.utf8.contains(0) else { throw failure() }
        let installed = sqlite3_set_authorizer(db, { _, code, first, second, _, _ in
            switch code {
            case SQLITE_READ, SQLITE_SELECT, SQLITE_INSERT, SQLITE_DELETE, SQLITE_UPDATE,
                 SQLITE_CREATE_TABLE, SQLITE_CREATE_INDEX:
                return SQLITE_OK
            case SQLITE_PRAGMA:
                return first.map { String(cString: $0) } == "user_version" ? SQLITE_OK : SQLITE_DENY
            case SQLITE_FUNCTION:
                return second.map { String(cString: $0) } == "coalesce" ? SQLITE_OK : SQLITE_DENY
            default:
                return SQLITE_DENY
            }
        }, nil)
        guard installed == SQLITE_OK else { throw failure(installed) }
        defer { sqlite3_set_authorizer(db, nil, nil) }
        var prepared: OpaquePointer?
        defer { sqlite3_finalize(prepared) }
        try sql.withCString { source in
            var tail: UnsafePointer<CChar>?
            let status = sqlite3_prepare_v2(db, source, -1, &prepared, &tail)
            guard status == SQLITE_OK else { throw failure(status) }
            guard tail?.pointee == 0 else { throw failure() }
        }
        let params = command["params"] as? [Any] ?? []
        guard let stmt = prepared, !read || sqlite3_stmt_readonly(stmt) != 0,
              sqlite3_bind_parameter_count(stmt) == params.count else { throw failure() }
        for (index, value) in params.enumerated() {
            let slot = Int32(index + 1)
            let status: Int32
            switch value {
            case is NSNull: status = sqlite3_bind_null(stmt, slot)
            case let number as NSNumber: status = sqlite3_bind_double(stmt, slot, number.doubleValue)
            case let text as String:
                status = sqlite3_bind_text(stmt, slot, text, Int32(text.utf8.count),
                                           unsafeBitCast(-1, to: sqlite3_destructor_type.self))
            default: throw failure()
            }
            guard status == SQLITE_OK else { throw failure(status) }
        }
        let indices = 0..<sqlite3_column_count(stmt)
        let columns = indices.map { String(cString: sqlite3_column_name(stmt, $0)) }
        var rows: [[Any]] = []
        while true {
            let status = sqlite3_step(stmt)
            if status == SQLITE_DONE { break }
            guard read, status == SQLITE_ROW else { throw failure(status) }
            rows.append(try indices.map { column -> Any in
                switch sqlite3_column_type(stmt, column) {
                case SQLITE_NULL: return NSNull()
                case SQLITE_INTEGER: return sqlite3_column_int64(stmt, column)
                case SQLITE_FLOAT: return sqlite3_column_double(stmt, column)
                case SQLITE_TEXT:
                    guard let text = sqlite3_column_text(stmt, column) else { throw failure() }
                    let bytes = UnsafeBufferPointer(start: text, count: Int(sqlite3_column_bytes(stmt, column)))
                    return String(decoding: bytes, as: UTF8.self)
                default: throw failure()
                }
            })
        }
        if !read { return Data() }
        return try JSONSerialization.data(withJSONObject: ["columns": columns, "rows": rows] as [String: Any])
    }

    private static func legacy(_ operation: String, _ payload: Data, _ folder: URL) throws -> Data {
        let manager = FileManager.default
        let path = String(decoding: payload, as: UTF8.self)
        let base = "app:/data/lexy"
        guard folder.resolvingSymlinksInPath().standardizedFileURL.path ==
                folder.deletingLastPathComponent().resolvingSymlinksInPath().appending(path: "lexy").path
        else { throw failure() }
        switch operation {
        case "legacy.list" where path == base:
            let files = manager.fileExists(atPath: folder.path)
                ? try manager.contentsOfDirectory(atPath: folder.path) : []
            return try JSONEncoder().encode(files)
        case "legacy.read" where path.hasPrefix(base + "/"), "legacy.remove" where path.hasPrefix(base + "/"):
            let file = String(path.dropFirst(base.count + 1))
            guard file.hasSuffix(".json"), !file.contains("/"), !file.utf8.contains(0) else { throw failure() }
            let url = folder.appending(component: file)
            let values = try url.resourceValues(forKeys: [.isRegularFileKey, .isSymbolicLinkKey])
            guard values.isRegularFile == true, values.isSymbolicLink != true else { throw failure() }
            if operation == "legacy.remove" {
                let names = ["garage", "status", "tires", "engine", "spec", "services", "climate", "closures", "maps", "observe-cleared"]
                guard names.contains(String(file.dropLast(5))) else { throw failure() }
                try manager.removeItem(at: url)
                return Data()
            }
            return try JSONEncoder().encode(Array(Data(contentsOf: url)))
        default: throw failure()
        }
    }

    private static func failure(_ status: Int32 = SQLITE_MISUSE) -> NSError {
        NSError(domain: "LexyStorage", code: Int(status), userInfo: [
            NSLocalizedDescriptionKey: "Lexy couldn’t access its saved data (SQLite \(status)). Check available storage and the database request."
        ])
    }
}
