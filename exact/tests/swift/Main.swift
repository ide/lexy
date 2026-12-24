// usage: tests [CLASS]...; run the test cases of the classes named, or of all
import XCTest

@main
struct Main {
    static func main() {
        openStage()
        let names = CommandLine.arguments.dropFirst()
        let suite = names.isEmpty ? XCTestSuite.default : XCTestSuite(name: "Lexy")
        for name in names {
            suite.addTest(XCTestSuite(forTestCaseClass: NSClassFromString("LexyTests.\(name)") as! XCTestCase.Type))
        }
        suite.run()
        exit(suite.testRun!.hasSucceeded && suite.testRun!.testCaseCount > 0 ? 0 : 1)
    }
}
