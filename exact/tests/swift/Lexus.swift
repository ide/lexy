import Foundation
import XCTest

/// Plays every server that the code under test reaches
final class Lexus: URLProtocol {
    struct Answer {
        var status = 200
        var headers: [String: String] = [:]
        var body: [Data] = []
        var isRedirect = false
        var failure: URLError.Code?
    }

    private static let lock = NSCondition()
    nonisolated(unsafe) private static var sent: [URLRequest] = []
    /// Answers each request, or leaves it waiting
    nonisolated(unsafe) static var answer: (URLRequest) -> Answer? = { _ in Answer() }

    static var requests: [URLRequest] { lock.withLock { sent } }

    static func reset() {
        lock.withLock { sent = [] }
        answer = { _ in Answer() }
    }

    /// Waits until that many requests have arrived
    static func wait(for count: Int) {
        lock.withLock {
            while sent.count < count {
                guard lock.wait(until: Date(timeIntervalSinceNow: 5)) else { return XCTFail("\(sent.count) of \(count) requests arrived") }
            }
        }
    }

    override class func canInit(with request: URLRequest) -> Bool { true }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }
    override func stopLoading() {}

    override func startLoading() {
        Self.lock.withLock {
            Self.sent.append(request)
            Self.lock.broadcast()
        }
        DispatchQueue.global().async { [self] in
            guard let answer = Self.answer(request) else { return }
            if let failure = answer.failure {
                return client!.urlProtocol(self, didFailWithError: URLError(failure))
            }
            let response = HTTPURLResponse(url: request.url!, statusCode: answer.status, httpVersion: "HTTP/1.1", headerFields: answer.headers)!
            if answer.isRedirect {
                // A session that follows it starts another request, and one that does not takes the rest of this answer
                client!.urlProtocol(self, wasRedirectedTo: URLRequest(url: URL(string: answer.headers["Location"]!)!), redirectResponse: response)
            }
            client!.urlProtocol(self, didReceive: response, cacheStoragePolicy: .notAllowed)
            answer.body.forEach { client!.urlProtocol(self, didLoad: $0) }
            client!.urlProtocolDidFinishLoading(self)
        }
    }
}
