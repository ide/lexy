import Foundation

enum LexyHTTP {
    struct Request: Decodable {
        let url: URL
        let method: String
        let headers: [[String]]
        let body: String?
        let timeout: Int

        func checked() throws -> URLRequest {
            guard url.scheme == "https", url.user == nil, url.password == nil, url.port == nil,
                  ["login.lexusdriverslogin.com", "onecdn.telematicsct.com"].contains(url.host ?? ""),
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
        let transfer = Transfer()
        let session = URLSession(configuration: configuration, delegate: transfer, delegateQueue: nil)
        defer { session.invalidateAndCancel() }
        let task = session.dataTask(with: request)
        task.resume()
        return try transfer.receive(timeout: input.timeout)
    }

    static func failure(_ message: String) -> NSError {
        NSError(domain: "LexyHTTP", code: 1, userInfo: [NSLocalizedDescriptionKey: message])
    }
}

// A single task writes on its serial delegate queue. Only completion releases the reader.
private final class Transfer: NSObject, URLSessionDataDelegate, @unchecked Sendable {
    private var bytes = Data()
    private var failure: Error?
    private var response: HTTPURLResponse?
    private let ready = DispatchSemaphore(value: 0)

    // Return the authorization redirect to OAuth for state and callback validation
    func urlSession(_ session: URLSession, task: URLSessionTask, willPerformHTTPRedirection response: HTTPURLResponse,
                    newRequest request: URLRequest, completionHandler: @escaping (URLRequest?) -> Void) {
        completionHandler(nil)
    }

    func urlSession(_ session: URLSession, dataTask: URLSessionDataTask, didReceive data: Data) {
        guard failure == nil else { return }
        guard data.count <= 4 * 1024 * 1024 - bytes.count else {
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

    func receive(timeout: Int) throws -> Data {
        guard ready.wait(timeout: .now() + .milliseconds(timeout)) == .success else {
            throw URLError(.timedOut)
        }
        if let failure { throw failure }
        guard let response else { throw URLError(.badServerResponse) }
        var headers = [String: String]()
        for name in ["content-type", "date", "location", "set-cookie"] {
            headers[name] = response.value(forHTTPHeaderField: name)
        }
        return try JSONSerialization.data(withJSONObject: [
            "status": response.statusCode,
            "headers": headers,
            "body": String(decoding: bytes, as: UTF8.self),
        ])
    }
}
