import XCTest

@MainActor final class CrewJourneys: XCTestCase {
    private let app = XCUIApplication()
    private let previewSession = UUID().uuidString
    private let jobID = "10000000-0000-4000-8000-000000000001"
    override func setUpWithError() throws { continueAfterFailure = false }
    private func launch(_ scenario: String) {
        app.launchArguments = ["--crew-fixture", scenario]
        app.launchEnvironment["CREW_PREVIEW_SESSION"] = previewSession
        app.launch()
        XCTAssertTrue(app.staticTexts["preview-banner"].waitForExistence(timeout: 20))
        let job = app.buttons["job-" + jobID]
        XCTAssertTrue(job.waitForExistence(timeout: 20))
        job.tap()
        XCTAssertTrue(app.staticTexts["execution-state"].waitForExistence(timeout: 20))
    }
    private func capture(_ name: String) {
        let attachment = XCTAttachment(screenshot: app.screenshot())
        attachment.name = name; attachment.lifetime = .keepAlways
        add(attachment)
    }
    func testRecoveryWithoutTerminationProofCannotOfferLinkedAttempt() {
        launch("recovery")
        XCTAssertEqual(app.staticTexts["execution-state"].label, "Recovery required")
        let stop = app.buttons["recovery-retain_uncertainty_and_stop"]
        for _ in 0..<6 where !stop.exists {
            #if os(macOS)
            app.scrollViews["job-transcript"].scroll(byDeltaX: 0, deltaY: -500)
            #else
            app.swipeUp()
            #endif
        }
        XCTAssertTrue(stop.waitForExistence(timeout: 5))
        XCTAssertFalse(app.buttons["recovery-authorize_linked_operation"].exists)
        XCTAssertFalse(app.switches["duplication-consent"].exists)
        capture("Recovery requires proof")
    }
    func testStoppedStateDisablesSending() {
        launch("stopped")
        XCTAssertEqual(app.staticTexts["execution-state"].label, "Stopped")
        XCTAssertFalse(app.buttons["send-message"].isEnabled)
        XCTAssertFalse(app.buttons["control-resume"].isEnabled)
        capture("Stopped job")
    }
    func testExactDraftSurvivesRelaunchWithoutSending() throws {
        launch("running")
        let text = "  exact fixture draft\n  "
        let editor = app.textViews["job-composer"]
        editor.tap(); editor.typeText(text)
        let saved = app.staticTexts["draft-state"]
        let predicate = NSPredicate(format: "label == %@", "Draft saved")
        XCTAssertEqual(XCTWaiter.wait(for: [XCTNSPredicateExpectation(predicate: predicate, object: saved)], timeout: 20), .completed)
        app.terminate()
        launch("running")
        let restored = try XCTUnwrap(app.textViews["job-composer"].value as? String)
        XCTAssertEqual(Data(restored.utf8), Data(text.utf8))
        capture("Restored exact draft")
    }
    func testLostStopReplyCannotAppearStopped() {
        launch("running")
        app.buttons["control-stop"].tap()
        let confirm = app.buttons["Stop automatic work"]
        XCTAssertTrue(confirm.waitForExistence(timeout: 5)); confirm.tap()
        XCTAssertTrue(app.staticTexts["job-error"].waitForExistence(timeout: 20))
        XCTAssertNotEqual(app.staticTexts["execution-state"].label, "Stopped")
        XCTAssertFalse(app.buttons["control-stop"].isEnabled)
    }
}
