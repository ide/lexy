import Device
import Foundation
@testable import LocalLexyHost
import XCTest

/// What the host sends and refuses to send, and how the reads of one vehicle go out together
final class HTTPTests: XCTestCase {
    private let lexus = "https://onecdn.telematicsct.com", identity = "https://login.lexusdriverslogin.com"

    override func setUp() {
        Lexus.reset()
        Clock.reset()
    }

    private func send(_ url: String, _ change: [String: Any?] = [:]) throws -> [String: Any] {
        var request: [String: Any?] = ["url": url, "method": "GET", "headers": [], "timeout": 5000]
        request.merge(change) { $1 }
        let payload = try JSONSerialization.data(withJSONObject: request.compactMapValues { $0 })
        let reply = try LexyHTTP.send(payload)
        return try JSONSerialization.jsonObject(with: reply) as! [String: Any]
    }

    private func assertRefused(_ url: String, _ change: [String: Any?] = [:], file: StaticString = #filePath, line: UInt = #line) {
        XCTAssertThrowsError(try send(url, change), "\(url) \(change)", file: file, line: line) { error in
            XCTAssertEqual((error as NSError).domain, "LexyHTTP", "\(error)", file: file, line: line)
        }
        XCTAssertEqual(Lexus.requests.count, 0, "it went out", file: file, line: line)
    }

    // MARK: - One request

    func testOnlyGrantedRequestsGoOut() {
        for url in [
            "http://login.lexusdriverslogin.com", "https://login.lexusdriverslogin.com.example.com", "https://example.com",
            "https://user@login.lexusdriverslogin.com", "https://:word@login.lexusdriverslogin.com", "https://login.lexusdriverslogin.com:9000",
            "https:login.lexusdriverslogin.com",
        ] {
            assertRefused(url)
        }
        for change in [["method": "DELETE"], ["timeout": 0], ["timeout": 60_001]] as [[String: Any]] {
            assertRefused(identity, change)
        }
        for header in [
            ["Host", "example.com"], ["connection", "close"], ["Content-Length", "1"], ["Transfer-Encoding", "chunked"], ["Proxy-Authorization", "x"],
            ["X Name", "x"], ["X-Name:", "x"], ["", "x"], ["X-Name", "a\nCookie: b"], ["X-Name"], ["X-Name", "a", "b"],
        ] {
            assertRefused(identity, ["headers": [header]])
        }
    }

    func testARequestCarriesWhatItWasGivenAndNoMore() throws {
        Lexus.answer = { request in
            Lexus.Answer(status: 201, headers: ["Date": "Wed, 23 Dec 2026 08:00:00 GMT", "Content-Type": "text/plain", "Set-Cookie": "a=b", "Retry-After": "3", "X-Other": "no"], body: [Data("né".utf8)])
        }
        let reply = try send("\(identity)/token", ["method": "POST", "headers": [["Cookie", "route=test"], ["X-GUID", "driver"]], "body": "a=1", "timeout": 60_000])
        let request = try XCTUnwrap(Lexus.requests.first)
        XCTAssertEqual([request.httpMethod, request.value(forHTTPHeaderField: "cookie"), request.value(forHTTPHeaderField: "x-guid")], ["POST", "route=test", "driver"])
        XCTAssertEqual(request.httpBodyStream.map(read), "a=1")
        XCTAssertFalse(request.httpShouldHandleCookies)
        XCTAssertEqual(request.timeoutInterval, 60)
        XCTAssertEqual(reply["status"] as? Int, 201)
        XCTAssertEqual(reply["body"] as? String, "né")
        XCTAssertEqual(reply["headers"] as? [String: String], ["date": "Wed, 23 Dec 2026 08:00:00 GMT", "content-type": "text/plain", "set-cookie": "a=b", "retry-after": "3"])
    }

    /// The OAuth client reads the authorization's redirect itself
    func testARedirectIsAnAnswer() throws {
        Lexus.answer = { _ in Lexus.Answer(status: 302, headers: ["Location": "https://example.com/next"], isRedirect: true) }
        let reply = try send(identity)
        XCTAssertEqual(reply["status"] as? Int, 302)
        XCTAssertEqual(reply["headers"] as? [String: String], ["location": "https://example.com/next"])
        XCTAssertEqual(Lexus.requests.count, 1)
    }

    func testAReplyHasALimit() throws {
        // Fill with ASCII bytes so JSONSerialization does not expand 4 MiB of NULs into 24 MiB of `\u0000` escapes
        let megabyte = Data(repeating: UInt8(ascii: "a"), count: 1024 * 1024)
        Lexus.answer = { _ in Lexus.Answer(body: Array(repeating: megabyte, count: 4)) }
        XCTAssertEqual((try send(identity)["body"] as? String)?.utf8.count, 4 * 1024 * 1024)
        Lexus.answer = { _ in Lexus.Answer(body: Array(repeating: megabyte, count: 4) + [Data(repeating: UInt8(ascii: "a"), count: 1), megabyte]) }
        XCTAssertThrowsError(try send(identity)) { XCTAssertTrue($0.localizedDescription.contains("exceeds 4 MiB")) }
    }

    func testASilentOrUnreachableServerFails() {
        Lexus.answer = { _ in
            Clock.advance(4.9)
            return Lexus.Answer()
        }
        XCTAssertNoThrow(try send(identity))
        Lexus.answer = { _ in
            Clock.advance(5)
            return nil
        }
        XCTAssertThrowsError(try send(identity)) { XCTAssertEqual(($0 as? URLError)?.code, .timedOut) }
        Lexus.answer = { _ in Lexus.Answer(failure: .notConnectedToInternet) }
        XCTAssertThrowsError(try send(identity)) { XCTAssertEqual(($0 as NSError).code, URLError.notConnectedToInternet.rawValue) }
    }

    // MARK: - A group of reads

    private func headers(_ vin: String = "VIN1", token: String = "first", correlation: String = UUID().uuidString) -> [[String]] {
        [["VIN", vin], ["Authorization", token], ["X-CorrelationID", correlation]]
    }

    private func read(_ path: String, group: UUID, starting others: [String] = [], _ headers: [[String]]? = nil) throws -> Int {
        // The host adds the first read's token to the others
        let peers = others.map { ["url": lexus + $0, "headers": [["VIN", "VIN1"]]] as [String: Any] }
        let expected = Lexus.requests.count + 1 + others.count
        defer { if !others.isEmpty { Lexus.wait(for: expected) } }
        return try send(lexus + path, ["headers": headers ?? self.headers(), "group": group.uuidString, "start": peers])["status"] as! Int
    }

    func testTheReadsOfAVehicleGoOutTogetherAndEachIsAnsweredOnce() throws {
        let others = ["/tires", "/engine", "/climate", "/spec", "/services"], group = UUID()
        let started = DispatchSemaphore(value: 0)
        Lexus.answer = { request in
            guard request.url!.path == "/status" else {
                started.signal()
                XCTAssertEqual(request.value(forHTTPHeaderField: "Authorization"), "first")
                return Lexus.Answer(status: 200 + others.firstIndex(of: request.url!.path)!)
            }
            // Answer only once every other one is out
            for _ in others where started.wait(timeout: .now() + 5) != .success { XCTFail("the others wait for this one") }
            return Lexus.Answer(status: 400)
        }
        XCTAssertEqual(try read("/status", group: group, starting: others), 400)
        for (index, path) in others.enumerated() {
            XCTAssertEqual(try read(path, group: group), 200 + index, "a failed status dropped \(path)")
        }
        XCTAssertEqual(Lexus.requests.count, 6)
        XCTAssertEqual(try read("/tires", group: group), 200)
        XCTAssertEqual(Lexus.requests.count, 7, "an old reply was used again")
    }

    func testOnlyTheSameRequestClaimsAReply() throws {
        for headers in [headers(token: "renewed"), headers("VIN2"), headers() + [["X-Brand", "L"]]] {
            Lexus.reset()
            let group = UUID()
            XCTAssertEqual(try read("/status", group: group, starting: ["/tires"]), 200)
            XCTAssertEqual(try read("/tires", group: group, headers), 200)
            XCTAssertEqual(Lexus.requests.count, 3, "\(headers)")
        }
    }

    func testAReplyIsForItsMomentOnly() throws {
        for pass in [Clock.advance, Clock.suspend] {
            Lexus.reset()
            let group = UUID()
            XCTAssertEqual(try read("/status", group: group, starting: ["/tires", "/engine"]), 200)
            pass(4.9)
            XCTAssertEqual(try read("/tires", group: group), 200)
            XCTAssertEqual(Lexus.requests.count, 3)
            pass(0.1)
            XCTAssertEqual(try read("/engine", group: group), 200)
            XCTAssertEqual(Lexus.requests.count, 4, "it answered with a reply of long ago")
        }
    }

    func testAGroupIsForOneVehicleOnOneHost() {
        let peer = { (url: String, vin: String) -> [String: Any] in ["url": url, "headers": [["VIN", vin]]] }
        let group = { (peers: [[String: Any]]) -> [String: Any?] in ["headers": self.headers(), "group": UUID().uuidString, "start": peers] }
        let tires = peer("\(lexus)/tires", "VIN1")
        assertRefused(lexus, group([peer("\(lexus)/tires", "VIN2")]))
        assertRefused(lexus, group([peer("\(identity)/tires", "VIN1")]))
        assertRefused(lexus, group(Array(repeating: tires, count: 6)))
        assertRefused(lexus, group([tires]).merging(["method": "POST"]) { $1 })
        assertRefused(lexus, group([tires]).merging(["body": "{}"]) { $1 })
        assertRefused(identity, group([peer("\(identity)/tires", "VIN1")]))
    }

    private func read(_ stream: InputStream) -> String {
        stream.open()
        defer { stream.close() }
        var buffer = [UInt8](repeating: 0, count: 4096)
        return String(decoding: buffer[..<max(0, stream.read(&buffer, maxLength: buffer.count))], as: UTF8.self)
    }
}
