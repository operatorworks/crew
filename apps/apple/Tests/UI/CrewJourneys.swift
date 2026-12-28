import XCTest

@MainActor final class CrewJourneys: XCTestCase {
    private let app = XCUIApplication()
    private let previewSession = UUID().uuidString
    private let jobID = "10000000-0000-4000-8000-000000000001"
    override func setUpWithError() throws { continueAfterFailure = false }
    private func launch(_ scenario: String, selectJob: Bool = true, arguments: [String] = []) {
        app.launchArguments = ["--crew-fixture", scenario] + arguments
        app.launchEnvironment["CREW_PREVIEW_SESSION"] = previewSession
        app.launch()
        XCTAssertTrue(app.staticTexts["preview-banner"].waitForExistence(timeout: 20))
        let job = app.buttons["job-" + jobID]
        XCTAssertTrue(job.waitForExistence(timeout: 20))
        if !selectJob { return }
        job.tap()
        XCTAssertTrue(app.staticTexts["execution-state"].waitForExistence(timeout: 20))
        capture("Initial " + scenario)
    }
    private func text(_ element: XCUIElement) -> String {
        element.label.isEmpty ? (element.value as? String ?? "") : element.label
    }
    private func capture(_ name: String) {
        let attachment = XCTAttachment(screenshot: app.screenshot())
        attachment.name = name; attachment.lifetime = .keepAlways
        add(attachment)
    }
    private func reveal(_ element: XCUIElement) {
        let transcript = app.scrollViews["job-transcript"]
        func visible() -> Bool {
            element.exists && element.isHittable && transcript.frame.insetBy(dx: 0, dy: 8).contains(CGPoint(x: element.frame.midX, y: element.frame.midY))
        }
        for _ in 0..<12 where !visible() {
            let above = element.exists && element.frame.midY < transcript.frame.midY
            #if os(macOS)
            transcript.scroll(byDeltaX: 0, deltaY: above ? 120 : -120)
            #else
            let start = transcript.coordinate(withNormalizedOffset: CGVector(dx: 0.98, dy: above ? 0.2 : 0.8))
            let end = transcript.coordinate(withNormalizedOffset: CGVector(dx: 0.98, dy: above ? 0.8 : 0.2))
            start.press(forDuration: 0.01, thenDragTo: end)
            #endif
        }
        XCTAssertTrue(element.waitForExistence(timeout: 5)); XCTAssertTrue(visible())
    }
    #if os(iOS)
    func testHarnessFiltersModelsAndPreservesAgentDraft() {
        launch("recovery", selectJob: false)
        app.buttons["create-agent"].tap()
        let name = app.textFields["agent-name"]
        name.tap()
        name.typeText("Draft agent")
        let harness = app.buttons["agent-harness"]
        harness.tap()
        app.buttons["Claude"].tap()
        app.buttons["agent-model"].tap()
        for family in ["Fable", "Opus", "Sonnet", "Haiku"] {
            XCTAssertTrue(app.buttons[family].exists)
        }
        app.buttons["Sonnet"].tap()
        XCTAssertTrue(app.buttons["confirm-create-agent"].isEnabled)
        harness.tap()
        app.buttons["Image generation"].tap()
        XCTAssertFalse(app.buttons["confirm-create-agent"].isEnabled)
        XCTAssertFalse(app.textViews["agent-instructions"].exists)
        XCTAssertEqual(name.value as? String, "Draft agent")
        app.buttons["agent-model"].tap()
        XCTAssertFalse(app.buttons["Sonnet"].exists)
        app.buttons["Fixture image · aaaaaa"].tap()
        XCTAssertTrue(app.buttons["confirm-create-agent"].isEnabled)
    }
    #endif
    func testRecoveryWithoutTerminationProofCannotOfferLinkedAttempt() {
        launch("recovery")
        XCTAssertEqual(text(app.staticTexts["execution-state"]), "Recovery required")
        let stop = app.buttons["recovery-retain_uncertainty_and_stop"]
        reveal(stop)
        XCTAssertFalse(app.buttons["recovery-authorize_linked_operation"].exists)
        XCTAssertFalse(app.switches["duplication-consent"].exists)
        capture("Recovery requires proof")
    }
    func testLinkedRecoveryRequiresReviewingItsFullScopeAndExplicitConsent() {
        launch("recovery-linked")
        let authorize = app.buttons["recovery-authorize_linked_operation"]
        let review = app.buttons["review-recovery-scope"]
        reveal(review); XCTAssertFalse(authorize.isEnabled)
        review.tap()
        let command = app.staticTexts.matching(NSPredicate(format: "label == %@ OR value == %@", "npm test", "npm test")).firstMatch
        XCTAssertTrue(command.waitForExistence(timeout: 10))
        let done = app.buttons["close-recovery-scope"]
        XCTAssertTrue(done.waitForExistence(timeout: 5)); done.tap()
        #if os(macOS)
        let consent = app.checkBoxes["duplication-consent"]
        #else
        let consent = app.switches["duplication-consent"]
        #endif
        reveal(consent); XCTAssertTrue(consent.isEnabled); XCTAssertFalse(authorize.isEnabled)
        #if os(macOS)
        consent.tap()
        #else
        consent.coordinate(withNormalizedOffset: CGVector(dx: 0.95, dy: 0.5)).tap()
        #endif
        let checked = NSPredicate(format: "value == %@ OR value == %@", "1", NSNumber(value: true))
        XCTAssertEqual(XCTWaiter.wait(for: [XCTNSPredicateExpectation(predicate: checked, object: consent)], timeout: 5), .completed)
        reveal(authorize); XCTAssertTrue(authorize.isEnabled)
        capture("Reviewed separate operation scope")
    }
    func testStoppedStateDisablesSending() {
        launch("stopped")
        XCTAssertEqual(text(app.staticTexts["execution-state"]), "Stopped")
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
        let predicate = NSPredicate(format: "label == %@ OR value == %@", "Draft saved", "Draft saved")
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
        let confirm = app.sheets.buttons.matching(identifier: "confirm-stop").firstMatch
        XCTAssertTrue(confirm.waitForExistence(timeout: 5)); confirm.tap()
        XCTAssertTrue(app.staticTexts["job-error"].waitForExistence(timeout: 20))
        XCTAssertNotEqual(text(app.staticTexts["execution-state"]), "Stopped")
        XCTAssertFalse(app.buttons["control-stop"].isEnabled)
    }
    func testDeniedNotificationsPreserveInAppUpdatesAndOpenCurrentJob() {
        launch("running", selectJob: false, arguments: ["--crew-notifications-denied"])
        let inbox = app.buttons["notification-inbox"]
        XCTAssertTrue(inbox.waitForExistence(timeout: 10)); inbox.tap()
        let limitation = app.staticTexts.matching(NSPredicate(format: "label CONTAINS %@ OR value CONTAINS %@", "denied", "denied")).firstMatch
        XCTAssertTrue(limitation.waitForExistence(timeout: 10))
        let update = app.buttons["notification-10000000-0000-4000-8000-000000000009"]
        XCTAssertTrue(update.waitForExistence(timeout: 10)); update.tap()
        XCTAssertTrue(app.staticTexts["execution-state"].waitForExistence(timeout: 20))
        XCTAssertEqual(text(app.staticTexts["execution-state"]), "Working")
        XCTAssertFalse(app.staticTexts["job-error"].exists)
        capture("In-app updates with notification permission denied")
    }
}
