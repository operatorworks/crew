import CrewAPI
import Foundation
import HTTPTypes
import OpenAPIRuntime
import Testing
@testable import CrewCore

private actor ScreenVault: CrewCredentialVault {
    let deviceID: String
    init(deviceID: String) { self.deviceID = deviceID }
    func read(endpoint: CrewEndpoint) -> StoredEnrollment? { .active(.init(bearer: "crewd.\(deviceID)." + String(repeating: "A", count: 43), deviceID: deviceID)) }
    func write(_ enrollment: StoredEnrollment, endpoint: CrewEndpoint) {}
    func remove(endpoint: CrewEndpoint) {}
}
private actor ScreenHTTP: ClientTransport {
    struct Call: Sendable { let operation: String; let body: Data? }
    var calls: [Call] = []
    let snapshot: Data
    init(snapshot: Data) { self.snapshot = snapshot }
    func send(_ request: HTTPRequest, body: HTTPBody?, baseURL: URL, operationID: String) async throws -> (HTTPResponse, HTTPBody?) {
        let bytes: Data?
        if let body { bytes = try await Data(collecting: body, upTo: 1_048_576) } else { bytes = nil }
        calls.append(.init(operation: operationID, body: bytes))
        let status = operationID == "job" ? 200 : operationID == "jobCommandStatus" ? 404 : 503
        return (.init(status: .init(code: status), headerFields: [.contentType: "application/json"]), HTTPBody(operationID == "job" ? snapshot : Data("{}".utf8)))
    }
}
private actor ScreenObserver: JobObserver {
    var opened = 0
    var closed = 0
    var opening: [CheckedContinuation<Void, Never>] = []
    var closing: [CheckedContinuation<Void, Never>] = []
    func watch(session: CredentialSession, deviceID: String, jobID: String, after: Int?, onFrame: @escaping @Sendable (Data, String?) async throws -> Void) async throws {
        opened += 1
        for waiter in opening { waiter.resume() }; opening = []
        do { try await Task.sleep(for: .seconds(300)) }
        catch {
            closed += 1
            for waiter in closing { waiter.resume() }; closing = []
            throw error
        }
    }
    func waitUntilOpen() async { if opened > closed { return }; await withCheckedContinuation { opening.append($0) } }
    func waitUntilClosed(_ count: Int) async { if closed >= count { return }; await withCheckedContinuation { closing.append($0) } }
}
private func snapshotData(_ name: String) throws -> Data {
    let url = try #require(Bundle.module.url(forResource: "native", withExtension: "json", subdirectory: "Fixtures"))
    let root = try #require(JSONSerialization.jsonObject(with: Data(contentsOf: url)) as? [String: Any])
    let snapshots = try #require(root["snapshots"] as? [[String: Any]])
    return try JSONSerialization.data(withJSONObject: #require(snapshots.first { ($0["name"] as? String) == name }?["value"]))
}
@MainActor private func screen(_ directory: URL, scenario: String = "running") throws -> (JobScreenModel, CommandJournal, ScreenHTTP, ScreenObserver) {
    let fixture = try NativeFixtures.load()
    let credentials = CredentialSession(endpoint: try CrewEndpoint("https://crew.example"), vault: ScreenVault(deviceID: try fixture.id("device")))
    let http = try ScreenHTTP(snapshot: snapshotData(scenario))
    let rest = NativeREST(session: credentials, transport: http)
    let journal = try CommandJournal(directory: directory, endpoint: CrewEndpoint("https://crew.example"), deviceID: fixture.id("device"), digest: { _ in String(repeating: "c", count: 64) })
    let observer = ScreenObserver()
    let model = try JobScreenModel(jobID: fixture.id("job"), rest: rest, journal: journal, commands: NativeCommands(journal: journal, rest: rest), observer: observer)
    return (model, journal, http, observer)
}

@Test @MainActor func exactEditedDraftReloadsAndNeverDispatchesOnRestore() async throws {
    let directory = FileManager.default.temporaryDirectory.appending(path: "crew-screen-draft-" + UUID().uuidString)
    defer { try? FileManager.default.removeItem(at: directory) }
    let exact = "  e\u{301} and é\n🪶  "
    func persist() async throws {
        let (model, store, http, _) = try screen(directory)
        model.editDraft("first")
        model.editDraft(exact)
        await model.flushDraft()
        #expect(model.draftIsSaved)
        #expect(await store.allEntries().count == 1)
        #expect(await http.calls.isEmpty)
    }
    try await persist()
    let (reopened, _, http, _) = try screen(directory)
    await reopened.restore()
    #expect(Data(reopened.draft.utf8) == Data(exact.utf8))
    #expect(reopened.requests[0].phase == .draft)
    #expect(await http.calls.isEmpty)
    await reopened.sendMessage()
    #expect(reopened.draft.isEmpty)
    #expect(reopened.requests[0].phase == .dispatchedUnknown)
    #expect(JobPresentation.requestText(reopened.requests[0]).map { Data($0.utf8) } == Data(exact.utf8))
}

@Test @MainActor func uncertainCardReplyCannotCreateASecondDecisionIdentity() async throws {
    let directory = FileManager.default.temporaryDirectory.appending(path: "crew-screen-card-" + UUID().uuidString)
    defer { try? FileManager.default.removeItem(at: directory) }
    let (model, store, http, _) = try screen(directory, scenario: "question")
    await model.refresh()
    let card = try #require(model.observation.snapshot?.cards.first)
    guard case .case1(let question) = card else { Issue.record("Missing question"); return }
    await model.send(JobActions.answer(question, text: " exact answer\n "))
    #expect(model.pendingCard(card))
    #expect(await store.allEntries().count == 1)
    await model.send(JobActions.answer(question, text: "changed answer"))
    #expect(await store.allEntries().count == 1)
    let first = try #require(await http.calls.first { $0.operation == "jobCommand" })
    #expect(await http.calls.filter { $0.operation == "jobCommand" }.count == 1)
    await model.retrySaved(model.requests[0].commandID)
    let posts = await http.calls.filter { $0.operation == "jobCommand" }
    #expect(posts.count == 2)
    #expect(posts[1].body == first.body)
}

@Test @MainActor func windowAndBackgroundLifecycleOnlyDisconnectObservation() async throws {
    let directory = FileManager.default.temporaryDirectory.appending(path: "crew-screen-window-" + UUID().uuidString)
    defer { try? FileManager.default.removeItem(at: directory) }
    let (model, store, http, observer) = try screen(directory)
    model.attach(); model.attach()
    await observer.waitUntilOpen()
    model.detach()
    #expect(await observer.closed == 0)
    model.suspend()
    await observer.waitUntilClosed(1)
    model.resume()
    await observer.waitUntilOpen()
    model.detach()
    await observer.waitUntilClosed(2)
    #expect(await observer.opened == 2)
    #expect(await store.allEntries().isEmpty)
    #expect(await http.calls.allSatisfy { $0.operation == "job" || $0.operation == "jobCommandStatus" })
}

@Test func jobPresentationDoesNotMistakeRequestedOrMergedStopForTermination() throws {
    let fixture = try NativeFixtures.load()
    let merged = try #require(fixture.snapshots.first { $0.name == "merged-stopping" }).value
    #expect(JobPresentation.work(merged.job) == "Pull request merged")
    #expect(JobPresentation.execution(merged.job) == "Stopping")
    var requested = fixture.snapshots[0].value.job
    requested.desired = .stopped
    #expect(JobPresentation.execution(requested) == "Stop requested")
    let recovery = try #require(fixture.snapshots.first { $0.name == "recovery" }).value
    guard case .RecoveryCard(let card) = recovery.cards[0] else { Issue.record("Missing recovery card"); return }
    #expect(throws: CrewFailure.conflict) { try JobActions.recover(card, choice: .authorizeLinkedOperation, acknowledged: true) }
    let stop = try JobActions.recover(card, choice: .retainUncertaintyAndStop, acknowledged: false)
    try JobActions.validate(stop, snapshot: recovery)
    var newer = recovery; newer.job.revision += 1
    #expect(throws: CrewFailure.conflict) { try JobActions.validate(stop, snapshot: newer) }
}

@Test @MainActor func lostCreationReplyHasASavedSubmissionInsteadOfANewIDRetry() async throws {
    let directory = FileManager.default.temporaryDirectory.appending(path: "crew-workspace-create-" + UUID().uuidString)
    defer { try? FileManager.default.removeItem(at: directory) }
    let url = try #require(Bundle.module.url(forResource: "native", withExtension: "json", subdirectory: "Fixtures"))
    let workspace = try PreviewConnection.make(data: Data(contentsOf: url), scenario: "running", directory: directory, hash: { _ in String(repeating: "e", count: 64) })
    await workspace.connect("https://crew.example")
    #expect(workspace.phase == .connected)
    let memberID = try #require(workspace.members.first?.memberId)
    let result = await workspace.createJob(memberID: memberID, text: " exact new job\n ")
    guard case .saved(let commandID) = result else { Issue.record("Uncertain creation should remain saved"); return }
    #expect(workspace.requests.count == 1)
    #expect(workspace.requests[0].commandID == commandID)
    #expect(workspace.requests[0].phase == .dispatchedUnknown)
    await workspace.reconcile()
    #expect(workspace.requests[0].phase == .dispatchedUnknown)
    await workspace.signOut()
    #expect(workspace.phase == .setup)
    #expect(workspace.jobs.isEmpty)
}

@Test @MainActor func aFullJournalCannotMakeAnUnpersistedDraftLookSaved() async throws {
    let directory = FileManager.default.temporaryDirectory.appending(path: "crew-screen-unsaved-" + UUID().uuidString)
    defer { try? FileManager.default.removeItem(at: directory) }
    let (model, store, http, _) = try screen(directory)
    let otherJob = UUID().uuidString.lowercased()
    for _ in 0..<100 {
        _ = try await store.prepare(.init(commandId: UUID().uuidString.lowercased(), action: .case1(.init(kind: .message, text: "Unsent elsewhere"))), jobID: otherJob)
    }
    await model.restore()
    let exact = "  keep this unsaved text\n  "
    model.editDraft(exact)
    await model.flushDraft()
    #expect(model.draft == exact)
    #expect(!model.draftIsSaved)
    #expect(model.draftSaveFailed)
    #expect(model.requests.isEmpty)
    #expect(await http.calls.isEmpty)
}
