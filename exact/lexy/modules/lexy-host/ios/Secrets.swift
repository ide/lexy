import ExactAppModules
import Foundation
import Security

/// The app's Keychain items, which stay on this device and can be read once it has been unlocked after a restart, so that
/// a background refresh can renew the session
enum LexySecrets {
    // The last two are what only early builds kept
    private static let names = ["lexy.lexus", "lexy.demo", "lexy.demo.session", "lexy.session", "lexy.maps"]

    private struct Request: Decodable {
        let name: String
        let value: String?
    }

    static func readAll() -> [SecretEntry] {
        names.map { name in
            do {
                return SecretEntry(name: name, value: try read(name), error: nil)
            } catch {
                return SecretEntry(name: name, value: nil, error: error.localizedDescription)
            }
        }
    }

    static func read(_ name: String) throws -> String? {
        var query = item(name)
        query[kSecReturnData] = true
        query[kSecMatchLimit] = kSecMatchLimitOne
        var result: CFTypeRef?
        let status = SecItemCopyMatching(query as CFDictionary, &result)
        if status == errSecItemNotFound {
            return nil
        }
        guard status == errSecSuccess else { throw failure(status) }
        guard let data = result as? Data, let value = String(data: data, encoding: .utf8) else {
            throw failure(errSecDecode)
        }
        return value
    }

    static func request(_ operation: String, _ payload: Data) throws -> Data {
        let request = try JSONDecoder().decode(Request.self, from: payload)
        guard names.contains(request.name) else { throw failure(errSecParam) }
        if operation == "secret.set", let value = request.value {
            try write(value, to: request.name)
        } else if operation == "secret.forget" {
            try forget(request.name)
        } else {
            throw failure(errSecParam)
        }
        return Data()
    }

    private static func write(_ value: String, to name: String) throws {
        let query = item(name)
        let fields: [CFString: Any] = [
            kSecValueData: Data(value.utf8),
            kSecAttrAccessible: kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly,
        ]
        var status = SecItemUpdate(query as CFDictionary, fields as CFDictionary)
        if status == errSecItemNotFound {
            status = SecItemAdd(query.merging(fields) { _, new in new } as CFDictionary, nil)
            // The write of a turn that Exact canceled can still land in between
            if status == errSecDuplicateItem {
                status = SecItemUpdate(query as CFDictionary, fields as CFDictionary)
            }
        }
        guard status == errSecSuccess else { throw failure(status) }
    }

    private static func forget(_ name: String) throws {
        let status = SecItemDelete(item(name) as CFDictionary)
        guard status == errSecSuccess || status == errSecItemNotFound else { throw failure(status) }
    }

    private static func item(_ name: String) -> [CFString: Any] {
        [
            kSecClass: kSecClassGenericPassword,
            kSecAttrService: Bundle.main.bundleIdentifier ?? "",
            kSecAttrAccount: name,
            kSecUseDataProtectionKeychain: true,
        ]
    }

    private static func failure(_ status: OSStatus) -> NSError {
        NSError(domain: NSOSStatusErrorDomain, code: Int(status), userInfo: [
            NSLocalizedDescriptionKey:
                "The app couldn’t access its session in Keychain (\(status)). Unlock the device and try again. If this persists, check the app’s secret permissions.",
        ])
    }
}

/// Whether there is a session with Lexus itself, not the demo's
public func hasLexusSession() -> Bool {
    (try? LexySecrets.read("lexy.demo")) != "1" && (try? LexySecrets.read("lexy.lexus"))?.isEmpty == false
}
