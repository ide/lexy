import Foundation

/// Renews the session for oauth/index.ts. Lexus spends a refresh token on receiving it, so the new one goes into the
/// session here, before the script hears of it: Exact drops the script of a read that another one replaces.
enum LexyRenewal {
    /// Beside the fields of the request itself
    private struct Renewal: Decodable {
        /// The Keychain item of the session
        let item: String
    }

    private struct Reply: Decodable {
        let status: Int
        let body: String
    }

    private struct Tokens: Decodable {
        let refresh_token: String
    }

    /// Blocks its thread until the reply is in and its refresh token is kept
    static func send(_ payload: Data) throws -> Data {
        let item = try JSONDecoder().decode(Renewal.self, from: payload).item
        let reply = try LexyHTTP.send(payload)
        // Answer whatever becomes of this, as the script checks the reply, keeps the rest of it, and says what it cannot
        try? keepRefreshToken(of: reply, in: item)
        return reply
    }

    private static func keepRefreshToken(of reply: Data, in item: String) throws {
        let reply = try JSONDecoder().decode(Reply.self, from: reply)
        let token = try JSONDecoder().decode(Tokens.self, from: Data(reply.body.utf8)).refresh_token
        guard (200..<300).contains(reply.status), !token.isEmpty, let kept = try LexySecrets.read(item),
              var session = try JSONSerialization.jsonObject(with: Data(kept.utf8)) as? [String: Any] else { return }
        session["refreshToken"] = token
        try LexySecrets.write(String(decoding: JSONSerialization.data(withJSONObject: session), as: UTF8.self), to: item)
    }
}
