import Foundation
import SQLite3

/// The app's SQLite database, and the files that builds before it kept
enum LexyStorage {
    static func request(_ operation: String, _ payload: Data) throws -> Data {
        guard let identifier = Bundle.main.bundleIdentifier else { throw failure() }
        let support = try FileManager.default.url(for: .applicationSupportDirectory, in: .userDomainMask,
                                                  appropriateFor: nil, create: true)
        return try request(operation, payload, support: support, identifier: identifier)
    }

    static func request(_ operation: String, _ payload: Data, support: URL, identifier: String) throws -> Data {
        // SQLite refuses a link anywhere in the path (NOFOLLOW), and the system's own directory is behind one. Resolve that
        // with realpath, as Foundation can shorten /private/var back to /var even after resolving links.
        guard let path = realpath(support.path, nil) else { throw failure(SQLITE_CANTOPEN) }
        defer { free(path) }
        let root = URL(fileURLWithFileSystemRepresentation: path, isDirectory: true, relativeTo: nil)
            .appending(path: "exact").appending(path: identifier).appending(path: "data")
        try FileManager.default.createDirectory(at: root, withIntermediateDirectories: true)
        switch operation {
        case "database.query", "database.write":
            return try database(operation, payload, root.appending(path: "lexy.db"))
        default:
            return try legacy(operation, payload, root.appending(path: "lexy"))
        }
    }

    // MARK: - The database

    private static func database(_ operation: String, _ payload: Data, _ file: URL) throws -> Data {
        var handle: OpaquePointer?
        let status = sqlite3_open_v2(file.path, &handle, SQLITE_OPEN_READWRITE | SQLITE_OPEN_CREATE | SQLITE_OPEN_NOFOLLOW, nil)
        defer { sqlite3_close(handle) }
        guard status == SQLITE_OK, let db = handle else { throw failure(status) }
        sqlite3_busy_timeout(db, 2000)

        let body = try JSONSerialization.jsonObject(with: payload)
        if let query = body as? [String: Any], operation == "database.query" {
            return try run(db, query, isRead: true)
        }
        guard let commands = body as? [[String: Any]], operation == "database.write" else { throw failure() }
        try control(db, "BEGIN IMMEDIATE")
        do {
            for command in commands {
                _ = try run(db, command, isRead: false)
            }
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

    /// Runs one statement of the app's, and answers its columns and rows when it reads
    private static func run(_ db: OpaquePointer, _ command: [String: Any], isRead: Bool) throws -> Data {
        guard let sql = command["sql"] as? String, !sql.utf8.contains(0) else { throw failure() }
        // Allow what database.ts uses. That leaves out transactions, which only this file begins and ends, other
        // databases, and changes to the schema other than new tables.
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
            // Refuse a second statement
            guard tail?.pointee == 0 else { throw failure() }
        }
        let params = command["params"] as? [Any] ?? []
        guard let statement = prepared, !isRead || sqlite3_stmt_readonly(statement) != 0,
              sqlite3_bind_parameter_count(statement) == params.count else { throw failure() }
        for (index, value) in params.enumerated() {
            try bind(value, to: Int32(index + 1), of: statement)
        }

        let columns = 0..<sqlite3_column_count(statement)
        var rows: [[Any]] = []
        while true {
            let status = sqlite3_step(statement)
            if status == SQLITE_DONE { break }
            guard isRead, status == SQLITE_ROW else { throw failure(status) }
            rows.append(try columns.map { try value(in: $0, of: statement) })
        }
        guard isRead else { return Data() }
        return try JSONSerialization.data(withJSONObject: [
            "columns": columns.map { String(cString: sqlite3_column_name(statement, $0)) }, "rows": rows,
        ] as [String: Any])
    }

    private static func bind(_ value: Any, to slot: Int32, of statement: OpaquePointer) throws {
        let status: Int32
        switch value {
        case is NSNull:
            status = sqlite3_bind_null(statement, slot)
        case let number as NSNumber:
            status = sqlite3_bind_double(statement, slot, number.doubleValue)
        case let text as String:
            // Have SQLite copy the text (SQLITE_TRANSIENT, which Swift does not import)
            let transient = unsafeBitCast(-1, to: sqlite3_destructor_type.self)
            status = sqlite3_bind_text(statement, slot, text, Int32(text.utf8.count), transient)
        default:
            throw failure()
        }
        guard status == SQLITE_OK else { throw failure(status) }
    }

    private static func value(in column: Int32, of statement: OpaquePointer) throws -> Any {
        switch sqlite3_column_type(statement, column) {
        case SQLITE_NULL: return NSNull()
        case SQLITE_INTEGER: return sqlite3_column_int64(statement, column)
        case SQLITE_FLOAT: return sqlite3_column_double(statement, column)
        case SQLITE_TEXT:
            guard let text = sqlite3_column_text(statement, column) else { throw failure() }
            let bytes = UnsafeBufferPointer(start: text, count: Int(sqlite3_column_bytes(statement, column)))
            return String(decoding: bytes, as: UTF8.self)
        default: throw failure()
        }
    }

    // MARK: - Earlier builds' files

    private static let legacyFiles = [
        "garage.json", "status.json", "tires.json", "engine.json", "spec.json", "services.json", "climate.json",
        "closures.json", "maps.json", "observe-cleared.json",
    ]

    /// Lists the folder "app:/data/lexy", or reads or removes one file in it
    private static func legacy(_ operation: String, _ payload: Data, _ folder: URL) throws -> Data {
        let manager = FileManager.default
        let path = String(decoding: payload, as: UTF8.self)
        guard !isLink(folder) else { throw failure() }
        if operation == "legacy.list", path == "app:/data/lexy" {
            let files = manager.fileExists(atPath: folder.path) ? try manager.contentsOfDirectory(atPath: folder.path) : []
            return try JSONEncoder().encode(files)
        }
        guard let name = legacyFiles.first(where: { path == "app:/data/lexy/\($0)" }) else { throw failure() }
        let file = folder.appending(component: name)
        guard !isLink(file) else { throw failure() }
        switch operation {
        case "legacy.read":
            return try JSONEncoder().encode(Array(Data(contentsOf: file)))
        case "legacy.remove":
            try manager.removeItem(at: file)
            return Data()
        default:
            throw failure()
        }
    }

    private static func isLink(_ url: URL) -> Bool {
        (try? url.resourceValues(forKeys: [.isSymbolicLinkKey]))?.isSymbolicLink == true
    }

    private static func failure(_ status: Int32 = SQLITE_MISUSE) -> NSError {
        NSError(domain: "LexyStorage", code: Int(status), userInfo: [
            NSLocalizedDescriptionKey: "Lexy couldn’t access its saved data (SQLite \(status)). Check available storage and the database request.",
        ])
    }
}
