import Foundation

/// Sends the app's HTTP requests: to the hosts that app.ts grants, without following a redirect, and keeping no cookie,
/// credential or reply. A group of vehicle reads goes out together, and each read then claims its reply.
enum LexyHTTP {
    struct Request: Decodable {
        let url: URL
        let method: String
        let headers: [[String]]
        let body: String?
        let timeout: Int
        let group: UUID?
        /// The other reads of the group, which its first request sends
        let start: [Read]?

        struct Read: Decodable {
            let url: URL
            let headers: [[String]]
        }

        func checked() throws -> URLRequest {
            guard url.scheme == "https", url.user == nil, url.password == nil, url.port == nil,
                  ["login.lexusdriverslogin.com", "onecdn.telematicsct.com", "lexy-50920011-production-1mhb1n.sbh.expo.app"].contains(url.host ?? ""),
                  ["GET", "POST", "PUT"].contains(method), (1...60_000).contains(timeout) else {
                throw failure("Request outside Lexy’s HTTPS grants. Check the destination, method and timeout.")
            }
            var request = URLRequest(url: url, timeoutInterval: Double(timeout) / 1000)
            request.httpMethod = method
            request.httpShouldHandleCookies = false
            request.httpBody = body.map { Data($0.utf8) }
            for pair in headers {
                guard pair.count == 2, pair[0].range(of: "^[A-Za-z0-9-]+$", options: .regularExpression) != nil,
                      !["host", "connection", "content-length", "transfer-encoding", "proxy-authorization"].contains(pair[0].lowercased()),
                      pair[1].rangeOfCharacter(from: .controlCharacters) == nil else {
                    throw failure("Invalid HTTP header. Use a plain header name and a single line of text.")
                }
                request.setValue(pair[1], forHTTPHeaderField: pair[0])
            }
            return request
        }
    }

    /// Blocks its thread until the reply is in
    static func send(_ payload: Data, configuration: URLSessionConfiguration = .ephemeral) throws -> Data {
        let input = try JSONDecoder().decode(Request.self, from: payload)
        let request = try input.checked()
        configuration.httpCookieStorage = nil
        configuration.urlCredentialStorage = nil
        configuration.urlCache = nil
        configuration.timeoutIntervalForResource = request.timeoutInterval
        if let group = input.group {
            let peers = input.start ?? []
            guard input.method == "GET", input.body == nil, input.url.host == "onecdn.telematicsct.com",
                  peers.count <= 5, peers.allSatisfy({ $0.url.host == input.url.host }) else {
                throw failure("Invalid vehicle read group. Use GET on the same Lexus API host.")
            }
            if peers.isEmpty, let pending = groups.claim(request, from: group) {
                return try pending.receive()
            }
            if !peers.isEmpty {
                groups.start(group, try peers.map { try peerRequest($0, of: request, timeout: input.timeout) }, configuration)
            }
        }
        return try Pending(request, configuration).receive()
    }

    private static func peerRequest(_ peer: Request.Read, of first: URLRequest, timeout: Int) throws -> URLRequest {
        var request = try Request(url: peer.url, method: "GET", headers: peer.headers, body: nil, timeout: timeout, group: nil, start: nil).checked()
        guard request.value(forHTTPHeaderField: "VIN") == first.value(forHTTPHeaderField: "VIN") else {
            throw failure("Vehicle mismatch. Group requests for one vehicle at a time.")
        }
        request.setValue(first.value(forHTTPHeaderField: "Authorization"), forHTTPHeaderField: "Authorization")
        return request
    }

    private static let groups = Groups()

    /// The replies that groups have asked for. Each is claimed once, by the same request for the same vehicle and session,
    /// and dropped once its time is up.
    private final class Groups: @unchecked Sendable {
        private let lock = NSLock()
        private var groups: [UUID: [URL: Pending]] = [:]

        func start(_ group: UUID, _ requests: [URLRequest], _ configuration: URLSessionConfiguration) {
            let pending = requests.map { ($0.url!, Pending($0, configuration)) }
            lock.withLock { groups[group] = Dictionary(pending) { $1 } }
            DispatchQueue.global().asyncAfter(deadline: .now() + configuration.timeoutIntervalForResource) { [self] in
                lock.withLock { groups[group] = nil }
            }
        }

        func claim(_ request: URLRequest, from group: UUID) -> Pending? {
            let pending = lock.withLock { groups[group]?.removeValue(forKey: request.url!) }
            return pending?.answers(request) == true ? pending : nil
        }
    }

    /// A request on its way. Letting go of it cancels it.
    private final class Pending: @unchecked Sendable {
        private let request: URLRequest
        private let deadline: DispatchTime
        private let transfer = Transfer()
        private let session: URLSession

        init(_ request: URLRequest, _ configuration: URLSessionConfiguration) {
            self.request = request
            deadline = .now() + request.timeoutInterval
            session = URLSession(configuration: configuration, delegate: transfer, delegateQueue: nil)
            session.dataTask(with: request).resume()
        }

        deinit { session.invalidateAndCancel() }

        /// Whether `other` asks for the same, which has a correlation ID of its own
        func answers(_ other: URLRequest) -> Bool {
            func headers(_ request: URLRequest) -> [String: String] {
                var headers = Dictionary((request.allHTTPHeaderFields ?? [:]).map { ($0.key.lowercased(), $0.value) }) { $1 }
                headers["x-correlationid"] = nil
                return headers
            }
            return deadline > .now() && headers(request) == headers(other)
        }

        func receive() throws -> Data {
            try transfer.receive(until: deadline)
        }
    }

    fileprivate static func failure(_ message: String) -> NSError {
        NSError(domain: "LexyHTTP", code: 1, userInfo: [NSLocalizedDescriptionKey: message])
    }
}

/// Collects one reply. Its session calls the delegate methods in turn, and `receive` reads what they left only after the
/// last of them signals.
private final class Transfer: NSObject, URLSessionDataDelegate, @unchecked Sendable {
    private var bytes = Data()
    private var failure: Error?
    private var response: HTTPURLResponse?
    private let ready = DispatchSemaphore(value: 0)

    // The OAuth client reads the authorization's redirect itself, to check its state and address
    func urlSession(_ session: URLSession, task: URLSessionTask, willPerformHTTPRedirection response: HTTPURLResponse,
                    newRequest request: URLRequest, completionHandler: @escaping @Sendable (URLRequest?) -> Void) {
        completionHandler(nil)
    }

    func urlSession(_ session: URLSession, dataTask: URLSessionDataTask, didReceive data: Data) {
        guard failure == nil else { return }
        guard bytes.count + data.count <= 4 * 1024 * 1024 else {
            failure = LexyHTTP.failure("The response exceeds 4 MiB. Request a smaller result.")
            dataTask.cancel()
            return
        }
        bytes.append(data)
    }

    func urlSession(_ session: URLSession, task: URLSessionTask, didCompleteWithError error: Error?) {
        failure = failure ?? error
        response = task.response as? HTTPURLResponse
        ready.signal()
    }

    func receive(until deadline: DispatchTime) throws -> Data {
        guard ready.wait(timeout: deadline) == .success else { throw URLError(.timedOut) }
        if let failure { throw failure }
        guard let response else { throw URLError(.badServerResponse) }
        var headers: [String: String] = [:]
        for name in ["content-type", "date", "location", "retry-after", "set-cookie"] {
            headers[name] = response.value(forHTTPHeaderField: name)
        }
        return try JSONSerialization.data(withJSONObject: [
            "status": response.statusCode,
            "headers": headers,
            "body": String(decoding: bytes, as: UTF8.self),
        ])
    }
}
