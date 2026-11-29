import XCTest

final class NativeTabTests: XCTestCase {
    func testRestoredSettingsFormSurvivesRepeat() throws {
        continueAfterFailure = false
        let app = XCUIApplication(bundleIdentifier: "com.exact.t3code.ios")
        app.launch()
        let settings = app.buttons["workspace-tab-settings"].firstMatch
        settings.tap()
        print("Settings landing\n" + app.debugDescription)
        let add = app.buttons.matching(NSPredicate(format: "identifier == %@ OR label == %@", "environment-add-environments", "Add environment")).firstMatch
        if !add.waitForExistence(timeout: 2) { app.descendants(matching: .any).matching(NSPredicate(format: "label == %@ AND (elementType == %d OR elementType == %d)", "Environments", XCUIElement.ElementType.cell.rawValue, XCUIElement.ElementType.button.rawValue)).firstMatch.tap() }
        XCTAssertTrue(add.waitForExistence(timeout: 3), app.debugDescription)
        add.tap()
        let form = app.staticTexts["Tap to scan"].firstMatch
        XCTAssertTrue(form.waitForExistence(timeout: 3), app.debugDescription)
        let usage = app.buttons["workspace-tab-usage"].firstMatch
        try XCTSkipUnless(usage.exists && usage.isHittable, "Tab bar not reachable on this detail screen")
        usage.tap()
        XCTAssertTrue(app.staticTexts["This month"].firstMatch.waitForExistence(timeout: 3), app.debugDescription)
        settings.tap()
        XCTAssertTrue(form.waitForExistence(timeout: 3), "First return lost form: " + app.debugDescription)
        print("First return restored Add environment")
        settings.tap()
        XCTAssertTrue(form.exists && form.isHittable, "Reselect lost restored form: " + app.debugDescription)
        XCTAssertTrue(settings.isSelected)
        let evidence = XCTAttachment(screenshot: app.screenshot())
        evidence.name = "Settings after reselection"
        evidence.lifetime = .keepAlways
        self.add(evidence)
    }
    func testSelection() throws {
        continueAfterFailure = false
        let app = XCUIApplication(bundleIdentifier: "com.exact.t3code.ios")
        app.launch()
        func tab(_ name: String) -> XCUIElement {
            app.buttons.matching(identifier: "workspace-tab-" + name).firstMatch
        }
        let usage = tab("usage")
        XCTAssertTrue(usage.waitForExistence(timeout: 12), app.debugDescription)
        XCTAssertTrue(usage.isHittable, app.debugDescription)
        usage.tap()
        func assertUsage(_ stage: String) {
            let selected = NSPredicate(format: "selected == true")
            XCTAssertEqual(XCTWaiter.wait(for: [XCTNSPredicateExpectation(predicate: selected, object: usage)], timeout: 3), .completed, stage + "\n" + app.debugDescription)
            print(stage + "\n" + app.debugDescription)
        }
        assertUsage("single Usage tap")
        for name in ["settings", "threads", "pullRequests", "usage"] {
            tab(name).tap()
        }
        usage.tap(withNumberOfTaps: 5, numberOfTouches: 1)
        assertUsage("after switches and five Usage taps")
    }
}
