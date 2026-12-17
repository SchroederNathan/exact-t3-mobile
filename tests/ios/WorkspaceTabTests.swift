import XCTest

final class WorkspaceTabTests: XCTestCase {
    func testWorkspaceSwitchesKeepSelectionAndContentTogether() throws {
        continueAfterFailure = false
        let app = XCUIApplication(bundleIdentifier: "com.exact.t3code.ios")
        app.launch()
        func hasLabel(_ label: String) -> Bool {
            app.descendants(matching: .any).matching(NSPredicate(format: "label == %@", label))
                .firstMatch.waitForExistence(timeout: 3)
        }
        let chats = app.buttons["workspace-tab-threads"].firstMatch
        let usage = app.buttons["workspace-tab-usage"].firstMatch
        let pulls = app.buttons["workspace-tab-pullRequests"].firstMatch
        let settings = app.buttons["workspace-tab-settings"].firstMatch
        XCTAssertTrue(chats.waitForExistence(timeout: 5))
        let split = app.buttons["Maximize content"].firstMatch.exists
        let usageCenter = usage.frame.midX

        usage.tap()
        XCTAssertTrue(app.buttons["Limits"].firstMatch.waitForExistence(timeout: 3))
        XCTAssertTrue(usage.isSelected)
        XCTAssertEqual(usage.frame.midX, usageCenter, accuracy: 1)

        pulls.tap()
        XCTAssertTrue(app.buttons["pull-filter-more"].firstMatch.waitForExistence(timeout: 3))
        XCTAssertTrue(pulls.isSelected)
        if split { XCTAssertTrue(hasLabel("Select a pull request")) }

        settings.tap()
        XCTAssertTrue(hasLabel("Environments"))
        XCTAssertTrue(settings.isSelected)
        XCTAssertTrue(chats.isHittable, "A first visit to Settings hid the workspace tabs")

        chats.tap()
        XCTAssertTrue(hasLabel("T3 Code, Chats"))
        XCTAssertTrue(chats.isSelected)
        usage.tap(withNumberOfTaps: 3, numberOfTouches: 1)
        XCTAssertTrue(app.buttons["Limits"].firstMatch.waitForExistence(timeout: 3))
        XCTAssertTrue(usage.isSelected)
    }

    func testReselectKeepsRestoredSettingsForm() throws {
        continueAfterFailure = false
        let app = XCUIApplication(bundleIdentifier: "com.exact.t3code.ios")
        app.launch()
        let settings = app.buttons["workspace-tab-settings"].firstMatch
        settings.tap()
        let addEnvironment = app.buttons.matching(NSPredicate(format: "identifier == %@ OR label == %@", "environment-add-environments", "Add environment")).firstMatch
        if !addEnvironment.waitForExistence(timeout: 2) || !addEnvironment.isHittable {
            app.descendants(matching: .any).matching(NSPredicate(format: "label == %@ AND (elementType == %d OR elementType == %d)", "Environments", XCUIElement.ElementType.cell.rawValue, XCUIElement.ElementType.button.rawValue)).firstMatch.tap()
        }
        addEnvironment.tap()
        let form = app.buttons["pair-scan"].firstMatch
        XCTAssertTrue(form.waitForExistence(timeout: 3))
        let usage = app.buttons["workspace-tab-usage"].firstMatch
        try XCTSkipUnless(usage.isHittable, "This layout hides workspace tabs on detail screens")
        usage.tap()
        XCTAssertTrue(app.buttons["Limits"].firstMatch.waitForExistence(timeout: 3))
        settings.tap()
        XCTAssertTrue(form.waitForExistence(timeout: 3))
        settings.tap()
        XCTAssertTrue(settings.isSelected)
        XCTAssertTrue(form.isHittable, "Reselecting Settings dismissed the restored form")
        let evidence = XCTAttachment(screenshot: app.screenshot())
        evidence.name = "Restored form after Settings reselection"
        evidence.lifetime = .keepAlways
        add(evidence)
    }
}
