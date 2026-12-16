import Flutter
import XCTest

@testable import openmmp

final class RunnerTests: XCTestCase {
  func testDescribesThePhone() throws {
    let answered = expectation(description: "answered")
    OpenmmpPlugin().handle(FlutterMethodCall(methodName: "describe", arguments: nil)) { result in
      let info = result as? [String: Any?]
      XCTAssertNotNil(info?["directory"] as? String)
      XCTAssertEqual(info?["isTest"] as? Bool, true)
      answered.fulfill()
    }
    wait(for: [answered], timeout: 5)
  }
}
