import Foundation

enum LexyHTTP {
    struct Request: Decodable {
        let url: URL
        let method: String
        let headers: [[String]]
        let body: String?
        let timeout: Int
        let group: UUID?
        struct Read: Decodable {
            let url: URL
            let headers: [[String]]
        }
        let start: [Read]?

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

    static func send(_ payload: Data, configuration: URLSessionConfiguration = .ephemeral) throws -> Data {
        guard !Thread.isMainThread else {
            throw failure("The main thread cannot wait for HTTP. Run this source on the carrier queue.")
        }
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
            if !peers.isEmpty {
                let requests = try peers.map { peer in
                    var next = try Request(url: peer.url, method: "GET", headers: peer.headers, body: nil,
                                           timeout: input.timeout, group: nil, start: nil).checked()
                    guard next.value(forHTTPHeaderField: "VIN") == request.value(forHTTPHeaderField: "VIN") else {
                        throw failure("Vehicle mismatch. Group requests for one vehicle at a time.")
                    }
                    next.setValue(request.value(forHTTPHeaderField: "Authorization"), forHTTPHeaderField: "Authorization")
                    return next
                }
                reads.start(group, requests, configuration)
            } else if let pending = reads.take(group, request) {
                return try pending.receive()
            }
        }
        return try Pending(request, configuration).receive()
    }

    private static let reads = InitialReads()

    // Each Ibex session supplies a random group. Consume a reply once, only for the same
    // vehicle and credentials. Expire unclaimed replies even if the screen closes.
    private final class InitialReads: @unchecked Sendable {
        private let lock = NSLock()
        private var groups: [UUID: [URL: Pending]] = [:]

        func start(_ group: UUID, _ requests: [URLRequest], _ configuration: URLSessionConfiguration) {
            var pending: [URL: Pending] = [:]
            for request in requests {
                if let url = request.url {
                    pending[url] = Pending(request, configuration)
                }
            }
            lock.withLock { groups[group] = pending }
            DispatchQueue.global().asyncAfter(deadline: .now() + configuration.timeoutIntervalForResource) { [self] in
                lock.withLock { groups[group] = nil }
            }
        }

        func take(_ group: UUID, _ request: URLRequest) -> Pending? {
            guard let url = request.url else { return nil }
            let pending = lock.withLock { groups[group]?.removeValue(forKey: url) }
            guard let pending, pending.matches(request) else { return nil }
            return pending
        }
    }

    private final class Pending: @unchecked Sendable {
        let request: URLRequest
        let transfer = Transfer()
        let deadline: DispatchTime
        let session: URLSession

        init(_ request: URLRequest, _ configuration: URLSessionConfiguration) {
            self.request = request
            deadline = .now() + request.timeoutInterval
            session = URLSession(configuration: configuration, delegate: transfer, delegateQueue: nil)
            session.dataTask(with: request).resume()
        }

        deinit { session.invalidateAndCancel() }

        func matches(_ other: URLRequest) -> Bool {
            func headers(_ request: URLRequest) -> [String: String] {
                var normalized: [String: String] = [:]
                for (key, value) in request.allHTTPHeaderFields ?? [:] {
                    let lower = key.lowercased()
                    if lower != "x-correlationid" {
                        normalized[lower] = value
                    }
                }
                return normalized
            }
            return deadline > .now() && headers(request) == headers(other)
        }

        func receive() throws -> Data {
            try transfer.receive(until: deadline)
        }
    }

    static func failure(_ message: String) -> NSError {
        NSError(domain: "LexyHTTP", code: 1, userInfo: [NSLocalizedDescriptionKey: message])
    }
}

// URLSession delegate callbacks and receive(until:) synchronize through lock.
private final class Transfer: NSObject, URLSessionDataDelegate, @unchecked Sendable {
    private let lock = NSLock()
    private var bytes = Data()
    private var failure: Error?
    private var response: HTTPURLResponse?
    private var completed = false
    private let ready = DispatchSemaphore(value: 0)

    // Return the authorization redirect to OAuth for state and callback validation
    func urlSession(_ session: URLSession, task: URLSessionTask, willPerformHTTPRedirection response: HTTPURLResponse,
                    newRequest request: URLRequest, completionHandler: @escaping @Sendable (URLRequest?) -> Void) {
        completionHandler(nil)
    }

    func urlSession(_ session: URLSession, dataTask: URLSessionDataTask, didReceive data: Data) {
        let exceeded = lock.withLock { () -> Bool in
            guard !completed, failure == nil else { return false }
            guard data.count <= 4 * 1024 * 1024 - bytes.count else {
                failure = LexyHTTP.failure("The response exceeds 4 MiB. Request a smaller result.")
                return true
            }
            bytes.append(data)
            return false
        }
        if exceeded {
            dataTask.cancel()
        }
    }

    func urlSession(_ session: URLSession, task: URLSessionTask, didCompleteWithError error: Error?) {
        let shouldSignal = lock.withLock { () -> Bool in
            guard !completed else { return false }
            completed = true
            failure = failure ?? error
            response = task.response as? HTTPURLResponse
            return true
        }
        if shouldSignal {
            ready.signal()
        }
    }

    func receive(until deadline: DispatchTime) throws -> Data {
        guard ready.wait(timeout: deadline) == .success else {
            throw URLError(.timedOut)
        }
        let (finalFailure, finalResponse, finalBytes) = lock.withLock { (failure, response, bytes) }
        if let finalFailure { throw finalFailure }
        guard let finalResponse else { throw URLError(.badServerResponse) }
        var headers = [String: String]()
        for name in ["content-type", "date", "location", "retry-after", "set-cookie"] {
            headers[name] = finalResponse.value(forHTTPHeaderField: name)
        }
        return try JSONSerialization.data(withJSONObject: [
            "status": finalResponse.statusCode,
            "headers": headers,
            "body": String(decoding: finalBytes, as: UTF8.self),
        ])
    }
}
