import CrewAPI
import Foundation
import Testing
@testable import CrewCore

private func directory() throws -> URL {
    let url = FileManager.default.temporaryDirectory.appending(path: "crew-journal-" + UUID().uuidString)
    try FileManager.default.createDirectory(at: url, withIntermediateDirectories: true)
    return url
}
private func journal(_ directory: URL, fixture: NativeFixtures) throws -> CommandJournal {
    try CommandJournal(directory: directory, endpoint: CrewEndpoint("https://crew.example"), deviceID: fixture.id("device"), digest: fixture.digest)
}
private func receipt(_ fixture: NativeFixtures, digest: String? = nil, outcome: Components.Schemas.CommandReceipt.OutcomePayload = .case1(.init(kind: .admitted))) throws -> Components.Schemas.CommandReceipt {
    .init(jobId: try fixture.id("job"), commandId: try fixture.id("command"), deviceId: try fixture.id("device"), admissionSequence: 1, payloadDigest: try digest ?? fixture.command("message").payloadDigest, outcome: outcome)
}
private func writeDispatched(_ directory: URL, fixture: NativeFixtures) async throws -> Data {
    let store = try journal(directory, fixture: fixture)
    let command = try CrewJSON.decoder().decode(Components.Schemas.JobCommand.self, from: Data(fixture.command("message").bodyCanonical.utf8))
    let draft = try await store.prepare(command, jobID: fixture.id("job"))
    #expect(draft.phase == .draft)
    #expect(await store.reconciliationCandidates().isEmpty)
    return try await store.beginExplicitDispatch(commandID: command.commandId).exactBody
}

@Test func lostReplyReopenPreservesIdentityBodyAndUnknownOutcome() async throws {
    let fixture = try NativeFixtures.load(), folder = try directory()
    defer { try? FileManager.default.removeItem(at: folder) }
    let dispatched = try await writeDispatched(folder, fixture: fixture)
    let reopened = try journal(folder, fixture: fixture)
    let entries = await reopened.allEntries()
    #expect(entries.count == 1)
    #expect(entries[0].phase == .dispatchedUnknown)
    #expect(entries[0].exactBody == dispatched)
    #expect(await reopened.reconciliationCandidates().count == 1)
    let retry = try await reopened.beginExplicitDispatch(commandID: fixture.id("command"))
    #expect(retry.commandID == entries[0].commandID)
    #expect(retry.exactBody == dispatched)
    await #expect(throws: CrewFailure.conflict) { try await reopened.discardUnsent(commandID: fixture.id("command")) }
    await #expect(throws: CrewFailure.conflict) { try await reopened.acknowledge(receipt(fixture, digest: String(repeating: "f", count: 64))) }
    try await reopened.acknowledge(receipt(fixture))
    #expect(await reopened.allEntries()[0].phase == .acknowledged)
    await #expect(throws: CrewFailure.conflict) { try await reopened.beginExplicitDispatch(commandID: fixture.id("command")) }
    let applied = try receipt(fixture, outcome: .case2(.init(kind: .applied, eventSequence: 41)))
    try await reopened.acknowledge(applied)
    try await reopened.acknowledge(receipt(fixture))
    #expect(await reopened.allEntries()[0].receipt == applied)
    #expect(await reopened.reconciliationCandidates().isEmpty)
    try await reopened.forgetSettled()
    #expect(await reopened.allEntries().isEmpty)
    let attributes = try FileManager.default.attributesOfItem(atPath: folder.appending(path: "commands.json").path)
    #expect((attributes[.posixPermissions] as? NSNumber)?.intValue == 0o600)
}

@Test func draftRequiresExplicitSendAndRejectsChangedIntent() async throws {
    let fixture = try NativeFixtures.load(), folder = try directory()
    defer { try? FileManager.default.removeItem(at: folder) }
    let store = try journal(folder, fixture: fixture)
    let command = try CrewJSON.decoder().decode(Components.Schemas.JobCommand.self, from: Data(fixture.command("message").bodyCanonical.utf8))
    let first = try await store.prepare(command, jobID: fixture.id("job"))
    let second = try await store.prepare(command, jobID: fixture.id("job"))
    #expect(first.exactBody == second.exactBody)
    #expect(await store.reconciliationCandidates().isEmpty)
    var changed = command
    changed.action = .case1(.init(kind: .message, text: "Different intent"))
    await #expect(throws: CrewFailure.conflict) { try await store.prepare(changed, jobID: fixture.id("job")) }
    await #expect(throws: CrewFailure.conflict) { try await store.acknowledge(receipt(fixture)) }
    #expect(throws: CrewFailure.conflict) { try journal(folder, fixture: fixture) }
    try await store.discardUnsent(commandID: command.commandId)
    #expect(await store.allEntries().isEmpty)
}

@Test func creationDigestMatchesServicePayloadAndDraftSurvivesReopen() async throws {
    let fixture = try NativeFixtures.load(), folder = try directory()
    defer { try? FileManager.default.removeItem(at: folder) }
    func prepare() async throws {
        let store = try journal(folder, fixture: fixture)
        let command = try CrewJSON.decoder().decode(Components.Schemas.CreateJob.self, from: Data(fixture.command("create").bodyCanonical.utf8))
        let entry = try await store.prepare(command, memberID: fixture.id("member"))
        #expect(entry.payloadDigest == (try fixture.command("create").payloadDigest))
    }
    try await prepare()
    let reopened = try journal(folder, fixture: fixture)
    #expect(await reopened.allEntries()[0].phase == .draft)
    #expect(await reopened.reconciliationCandidates().isEmpty)
}

@Test func symlinkJournalIsRejected() throws {
    let fixture = try NativeFixtures.load(), folder = try directory()
    defer { try? FileManager.default.removeItem(at: folder) }
    let target = folder.appending(path: "foreign.json")
    try Data("{}".utf8).write(to: target)
    try FileManager.default.createSymbolicLink(at: folder.appending(path: "commands.json"), withDestinationURL: target)
    #expect(throws: CrewFailure.unavailable) { try journal(folder, fixture: fixture) }
    #expect(try Data(contentsOf: target) == Data("{}".utf8))
}
