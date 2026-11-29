import XCTest

final class WorkspaceTabTests: XCTestCase {
    func testReselectKeepsRestoredSettingsForm() throws {
        continueAfterFailure = false
        let app = XCUIApplication(bundleIdentifier: "com.exact.t3code.ios")
        app.launch()
        let settings = app.buttons["workspace-tab-settings"].firstMatch
        settings.tap()
        let addEnvironment = app.buttons.matching(NSPredicate(format: "identifier == %@ OR label == %@", "environment-add-environments", "Add environment")).firstMatch
        if !addEnvironment.waitForExistence(timeout: 2) {
            app.descendants(matching: .any).matching(NSPredicate(format: "label == %@ AND (elementType == %d OR elementType == %d)", "Environments", XCUIElement.ElementType.cell.rawValue, XCUIElement.ElementType.button.rawValue)).firstMatch.tap()
        }
        addEnvironment.tap()
        let form = app.staticTexts["Tap to scan"].firstMatch
        XCTAssertTrue(form.waitForExistence(timeout: 3))
        let usage = app.buttons["workspace-tab-usage"].firstMatch
        try XCTSkipUnless(usage.isHittable, "This layout hides workspace tabs on detail screens")
        usage.tap()
        XCTAssertTrue(app.staticTexts["This month"].firstMatch.waitForExistence(timeout: 3))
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
