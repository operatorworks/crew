import Foundation
import Testing
@testable import CrewCore

@Test func sharedWatchStatesExplainTheWaitAndPreviousLimit() throws {
    let fixture = try NativeFixtures.load()
    for (name, title) in [
        ("watch-observing", "Watching pull request"),
        ("watch-owner-queued", "Waiting for a fresh PR check"),
        ("watch-repairing", "Working on your repair batch"),
        ("watch-retry", "Waiting to retry repair"),
        ("watch-budget-wait", "Waiting for repair budget"),
        ("watch-recovery", "Recovery required")
    ] {
        let watch = try #require(fixture.snapshots.first { $0.name == name }?.value.watch)
        #expect(JobPresentation.watchRepair(watch) == title)
    }
    let budget = try #require(fixture.snapshots.first { $0.name == "watch-budget-wait" }?.value.watch)
    #expect(JobPresentation.watchOutcome(budget) == "Previous repair reached its tool limit.")
    let retry = try #require(fixture.snapshots.first { $0.name == "watch-retry" }?.value.watch)
    #expect(JobPresentation.watchOutcome(retry) == "Previous repair reached its time limit.")
    let limited = try #require(fixture.snapshots.first { $0.name == "watch-rate-limit" }?.value.watch)
    #expect(JobPresentation.watchReadFailure(limited) == "GitHub asked us to wait before checking again.")
}

@Test func recoveryFileTextWithNullCharactersIsVisibleAndLossless() throws {
    let original = "literal \\u0000, actual \u{0}, quote \"\n\t\r\u{1}e\u{301} 🪶"
    let displayed = JobPresentation.fileText(original)
    let label = "Text with control characters shown as escapes:\n"
    #expect(displayed.hasPrefix(label))
    #expect(!displayed.contains("\u{0}"))
    #expect(displayed.contains("literal \\\\u0000"))
    #expect(displayed.contains("actual \\u0000"))
    let decoded = try JSONDecoder().decode(String.self, from: Data(displayed.dropFirst(label.count).utf8))
    #expect(decoded.utf8.elementsEqual(original.utf8))
}

@Test func ordinaryRecoveryFileTextKeepsItsOriginalFormatting() {
    let original = "\\u0000 is literal text\n\tKeep e\u{301}, é and 🪶 exactly.\r\n"
    #expect(JobPresentation.fileText(original).utf8.elementsEqual(original.utf8))
}


@Test func publicationReviewExposesInvisibleControlsWithoutChangingTheirBytes() throws {
    let original = "Exact e\u{301} and é 🪶\u{1}\u{7f}\u{85}\u{202e}\u{2066}\r\n"
    let displayed = JobPresentation.fileText(original), label = "Text with control characters shown as escapes:\n"
    #expect(displayed.hasPrefix(label))
    for code in ["0001", "007f", "0085", "202e", "2066"] { #expect(displayed.contains("\\u" + code)) }
    let decoded = try JSONDecoder().decode(String.self, from: Data(displayed.dropFirst(label.count).utf8))
    #expect(decoded.utf8.elementsEqual(original.utf8))
}
