import Foundation

private final class Fixture: URLProtocol {
    override class func canInit(with request: URLRequest) -> Bool { true }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }

    private static let started = DispatchSemaphore(value: 0)
    static let peers = ["/tires", "/engine", "/climate", "/spec", "/subscriptions"]

    override func startLoading() {
        if request.url?.path == "/status" {
            DispatchQueue.global().async { [self] in
                let deadline = DispatchTime.now() + 2
                for _ in Self.peers {
                    if Self.started.wait(timeout: deadline) != .success {
                        finish(503)
                        return
                    }
                }
                finish(400)
            }
            return
        }
        if let path = request.url?.path, Self.peers.contains(path) {
            if request.value(forHTTPHeaderField: "X-CorrelationID") == "later" {
                finish(409)
                return
            }
            precondition(request.value(forHTTPHeaderField: "Authorization") == "original")
            precondition(request.value(forHTTPHeaderField: "X-Endpoint") == path)
            Self.started.signal()
            finish(200)
            return
        }
        precondition(request.value(forHTTPHeaderField: "Cookie") == "route=test")
        precondition(!request.httpShouldHandleCookies)
        let large = request.url!.path == "/large"
        let response = HTTPURLResponse(url: request.url!, statusCode: large ? 200 : 302, httpVersion: nil,
                                       headerFields: ["Location": "https://example.com/callback", "Set-Cookie": "route=next"])!
        client!.urlProtocol(self, didReceive: response, cacheStoragePolicy: .notAllowed)
        client!.urlProtocol(self, didLoad: large ? Data(count: 4 * 1024 * 1024 + 1) : Data("test".utf8))
        client!.urlProtocolDidFinishLoading(self)
    }
    private func finish(_ status: Int) {
        let response = HTTPURLResponse(url: request.url!, statusCode: status, httpVersion: nil, headerFields: nil)!
        client!.urlProtocol(self, didReceive: response, cacheStoragePolicy: .notAllowed)
        client!.urlProtocolDidFinishLoading(self)
    }

    override func stopLoading() {}
}

@main
enum HTTPCheck {
    static func main() async throws {
        try await Task.detached {
            let configuration = URLSessionConfiguration.ephemeral
            configuration.protocolClasses = [Fixture.self]
            func send(_ url: String) throws -> Data {
                let input = try JSONSerialization.data(withJSONObject: [
                    "url": url, "method": "POST", "headers": [["Cookie", "route=test"]], "timeout": 15000, "body": "{}",
                ])
                return try LexyHTTP.send(input, configuration: configuration)
            }
            let origin = "https://onecdn.telematicsct.com"
            let group = UUID().uuidString
            func read(_ path: String, _ correlation: String, _ start: [String], token: String = "original") throws -> Int {
                let peers: [[String: Any]] = start.map { url in
                    ["url": url, "headers": [["X-Endpoint", URL(string: url)!.path], ["VIN", "test"], ["X-CorrelationID", UUID().uuidString]]]
                }
                let input = try JSONSerialization.data(withJSONObject: [
                    "url": origin + path, "method": "GET", "timeout": 5000,
                    "headers": [["X-CorrelationID", correlation], ["VIN", "test"], ["Authorization", token], ["X-Endpoint", path]],
                    "group": group, "start": peers,
                ])
                let data = try LexyHTTP.send(input, configuration: configuration)
                return (try JSONSerialization.jsonObject(with: data) as! [String: Any])["status"] as! Int
            }
            let urls = Fixture.peers.map { origin + $0 }
            let status = try read("/status", "first", urls)
            precondition(status == 400, "Status must start alongside every independent request.")
            for path in Fixture.peers {
                let response = try read(path, "later", [])
                precondition(response == 200, "A failed status request dropped the reply for \(path).")
            }
            let next = try read("/tires", "later", [])
            precondition(next == 409, "A later refresh reused an earlier tire reply.")

            _ = try read("/status", "first", urls)
            let rotated = try read("/tires", "later", [], token: "rotated")
            precondition(rotated == 409, "A new token received the old session’s reply.")

            do {
                _ = try read("/status", "first", ["https://login.lexusdriverslogin.com/tires"])
                fatalError("A vehicle read sent its credentials to another host.")
            } catch {
                precondition((error as NSError).domain == "LexyHTTP")
            }

            let host = "login.lexusdriverslogin.com"
            let data = try send("https://\(host)/test")
            let reply = try JSONSerialization.jsonObject(with: data) as! [String: Any]
            let headers = reply["headers"] as! [String: String]
            precondition(reply["status"] as? Int == 302 && reply["body"] as? String == "test")
            precondition(headers["location"] == "https://example.com/callback" && headers["set-cookie"] == "route=next")
            for url in ["http://\(host)", "https://\(host).example.com", "https://user@\(host)", "https://\(host):9000", "https://\(host)/large"] {
                do {
                    _ = try send(url)
                    fatalError("The transport accepted \(url)")
                } catch {
                    precondition((error as NSError).domain == "LexyHTTP")
                }
            }
        }.value
        print("PASS simultaneous vehicle GETs, single-use replies, destination restrictions and response size limit")
    }
}
