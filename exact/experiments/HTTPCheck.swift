import Foundation

private final class Fixture: URLProtocol {
    override class func canInit(with request: URLRequest) -> Bool { true }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }

    override func startLoading() {
        precondition(request.value(forHTTPHeaderField: "Cookie") == "route=test")
        precondition(!request.httpShouldHandleCookies)
        let large = request.url!.path == "/large"
        let response = HTTPURLResponse(url: request.url!, statusCode: large ? 200 : 302, httpVersion: nil,
                                       headerFields: ["Location": "https://example.com/callback", "Set-Cookie": "route=next"])!
        client!.urlProtocol(self, didReceive: response, cacheStoragePolicy: .notAllowed)
        client!.urlProtocol(self, didLoad: large ? Data(count: 4 * 1024 * 1024 + 1) : Data("test".utf8))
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
        print("PASS buffered HTTP, destination restrictions and response size limit")
    }
}
