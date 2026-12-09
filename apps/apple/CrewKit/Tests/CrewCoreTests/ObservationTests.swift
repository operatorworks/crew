import CrewAPI
import Foundation
import Testing
@testable import CrewCore

@Test func reconnectReplacesLiveProjectionAndPreservesPagedHistory() throws {
    let fixture = try NativeFixtures.load()
    var reducer = try JobObservationReducer(jobID: fixture.id("job"))
    let snapshot = fixture.snapshots[0].value
    try reducer.replace(snapshot, eventID: "40")
    let page = Components.Schemas.JobHistoryResponse(events: [fixture.events[0]], next: nil)
    try reducer.appendHistory(page, after: 0)
    try reducer.appendHistory(page, after: 0)
    #expect(reducer.history.count == 1)
    #expect(reducer.displayedMessages.count == 2)
    reducer.disconnected()
    #expect(reducer.isStale)
    #expect(reducer.snapshot?.messages.last?.phase == .partial)
    var replacement = snapshot
    replacement.messages = [snapshot.messages[1]]
    try reducer.replace(replacement, eventID: "40")
    #expect(reducer.history.count == 1)
    #expect(reducer.displayedMessages.count == 2)
    #expect(!reducer.isStale)
    #expect(throws: CrewFailure.invalidResponse) { try reducer.replace(replacement, eventID: "41") }
    #expect(throws: CrewFailure.invalidResponse) { try reducer.replace(replacement, eventID: "040") }
    replacement.cursor = 39; replacement.job.latestEventSequence = 39
    #expect(throws: CrewFailure.invalidResponse) { try reducer.replace(replacement) }
    #expect(throws: CrewFailure.cursorExpired) { try reducer.appendHistory(.init(events: [fixture.events[1]], next: nil), after: 1) }
}

@Test func boundedHistorySupportsMoreThanThreeHundredTurns() throws {
    let fixture = try NativeFixtures.load()
    var reducer = try JobObservationReducer(jobID: fixture.id("job"))
    try reducer.replace(fixture.snapshots[0].value)
    for start in [1, 101, 201, 301] {
        let events = (start..<(start + 100)).map { sequence in
            Components.Schemas.JobEvent(jobId: fixture.ids["job"] ?? "", sequence: sequence, provenance: .model, at: Date(timeIntervalSince1970: 0), payload: .case1(.init(kind: .message, messageId: "turn-\(sequence)", text: "Synthetic turn \(sequence)")))
        }
        try reducer.appendHistory(.init(events: events, next: start == 301 ? nil : start + 99), after: start - 1)
    }
    #expect(reducer.history.count == 400)
    #expect(reducer.snapshot?.messages.count == 2)
    #expect(reducer.isStale)
    let page = Array(reducer.history[200..<300])
    try reducer.beginHistory(after: 200)
    try reducer.appendHistory(.init(events: page, next: 300), after: 200)
    #expect(reducer.history.count == 100)
    #expect(reducer.snapshot?.cursor == 40)
}

@Test func canonicalSnapshotFrameUsesOfficialDecoderAndStrictWireBoundary() throws {
    let fixture = try NativeFixtures.load()
    var reducer = try JobObservationReducer(jobID: fixture.id("job"))
    let url = try #require(Bundle.module.url(forResource: "snapshot", withExtension: "sse", subdirectory: "Fixtures"))
    let frame = try String(contentsOf: url, encoding: .utf8)
    let data = try #require(frame.split(separator: "\n").first { $0.hasPrefix("data: ") })
    _ = try reducer.consume(Data(data.dropFirst(6).utf8), eventID: "40")
    #expect(reducer.snapshot?.cursor == 40)
    let expired = Data(#"{"type":"RUN_ERROR","code":"CURSOR_EXPIRED","message":"Expired"}"#.utf8)
    #expect(throws: CrewFailure.cursorExpired) { try reducer.consume(expired, eventID: nil) }
    #expect(reducer.isStale)
    #expect(reducer.history.isEmpty)
    #expect(throws: CrewFailure.invalidResponse) { try reducer.consume(Data("{}".utf8), eventID: nil) }
    #expect(reducer.snapshot?.job.desired == .running)
}

@Test func confirmedAbandonedRepliesSurviveHistoryAndCannotBeReplacedByACompletedOrPartialReply() throws {
    let fixture = try NativeFixtures.load(), jobID = try fixture.id("job")
    var reducer = try JobObservationReducer(jobID: jobID)
    let event = Components.Schemas.JobEvent(jobId: jobID, sequence: 1, provenance: .model, at: Date(timeIntervalSince1970: 0),
        payload: .case7(.init(kind: .messageAbandoned, messageId: "model:abandoned", text: "Incomplete e\u{301} 🪶")))
    var partial = fixture.snapshots[0].value
    partial.messages = [.init(messageId: "model:abandoned", role: .model, text: "Incomplete e\u{301} 🪶", phase: .partial, truncated: false)]
    try reducer.replace(partial)
    try reducer.appendHistory(.init(events: [event], next: nil), after: 0)
    let abandoned = try #require(reducer.displayedMessages.first)
    #expect(abandoned.phase == .abandoned)
    #expect(abandoned.role == .model)
    var snapshot = fixture.snapshots[0].value
    snapshot.messages = [abandoned]
    try reducer.replace(snapshot)
    snapshot.messages[0].phase = .partial
    #expect(throws: CrewFailure.invalidResponse) { try reducer.replace(snapshot) }
    snapshot.messages[0].phase = .committed
    #expect(throws: CrewFailure.invalidResponse) { try reducer.replace(snapshot) }
    var wrongProvenance = event
    wrongProvenance.provenance = .owner
    #expect(throws: CrewFailure.invalidResponse) { try ContractValidation.event(wrongProvenance, jobID: jobID) }
}

@Test func replacingALiveWindowCannotDowngradeOrRewriteACompletedReply() throws {
    let fixture = try NativeFixtures.load()
    var reducer = try JobObservationReducer(jobID: fixture.id("job"))
    var snapshot = fixture.snapshots[0].value
    snapshot.messages = [.init(messageId: "model:completed", role: .model, text: "Exact final reply", phase: .committed, truncated: false)]
    try reducer.replace(snapshot)
    for phase: Components.Schemas.JobMessage.PhasePayload in [.partial, .abandoned] {
        var changed = snapshot
        changed.messages[0].phase = phase
        #expect(throws: CrewFailure.invalidResponse) { try reducer.replace(changed) }
    }
    snapshot.messages[0].text = "Rewritten reply"
    #expect(throws: CrewFailure.invalidResponse) { try reducer.replace(snapshot) }
}

@Test func toolProgressAdvancesItsCursorWithoutInvalidatingTheOwnerDecisionRevision() throws {
    let fixture = try NativeFixtures.load()
    var reducer = try JobObservationReducer(jobID: fixture.id("job"))
    let initial = fixture.snapshots[0].value
    try reducer.replace(initial)
    var progress = initial
    progress.cursor += 1; progress.job.latestEventSequence = progress.cursor
    let text = "Partial command output:\n\nStdout (14 source bytes):\nlinked_partial\n\nStderr (0 source bytes):\n"
    progress.activeTools = [.init(operationId: "20000000-0000-4000-8000-000000000001", generation: 1, name: "command", phase: .running,
        text: text, originalBytes: 14, truncated: false)]
    try reducer.replace(progress, eventID: String(progress.cursor))
    #expect(reducer.snapshot?.job.revision == initial.job.revision)
    #expect(reducer.snapshot?.cursor == initial.cursor + 1)
    #expect(reducer.snapshot?.activeTools.first?.text.utf8.elementsEqual(text.utf8) == true)
    #expect(reducer.snapshot?.cards == initial.cards)
}
