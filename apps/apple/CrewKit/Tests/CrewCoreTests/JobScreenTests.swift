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
    let history: [Components.Schemas.JobEvent]
    private var failHistory = false
    private var failArtifact = false
    var artifactReads: [String] = []
    init(snapshot: Data, history: [Components.Schemas.JobEvent] = []) { self.snapshot = snapshot; self.history = history }
    func failNextHistoryRead() { failHistory = true }
    func failNextArtifactRead() { failArtifact = true }
    func send(_ request: HTTPRequest, body: HTTPBody?, baseURL: URL, operationID: String) async throws -> (HTTPResponse, HTTPBody?) {
        let bytes: Data?
        if let body { bytes = try await Data(collecting: body, upTo: 1_048_576) } else { bytes = nil }
        calls.append(.init(operation: operationID, body: bytes))
        if operationID == "jobHistory" {
            if failHistory { failHistory = false; return (.init(status: .serviceUnavailable), HTTPBody(Data("{}".utf8))) }
            let query = URLComponents(string: request.path ?? "")?.queryItems ?? []
            let after = query.first { $0.name == "after" }.flatMap { Int($0.value ?? "") } ?? 0
            let limit = query.first { $0.name == "limit" }.flatMap { Int($0.value ?? "") } ?? 100
            let remaining = history.filter { $0.sequence > after }, events = Array(remaining.prefix(limit))
            let rows = try events.map { event -> [String: Any] in
                var row = try #require(JSONSerialization.jsonObject(with: CrewJSON.encoder().encode(event)) as? [String: Any])
                if case .case1(let message) = event.payload, message.commandId == nil {
                    var payload = try #require(row["payload"] as? [String: Any])
                    payload["commandId"] = NSNull(); row["payload"] = payload
                }
                return row
            }
            let next: Any
            if remaining.count > events.count { next = try #require(events.last?.sequence) } else { next = NSNull() }
            let page: [String: Any] = ["events": rows, "next": next]
            return (.init(status: .ok, headerFields: [.contentType: "application/json"]), HTTPBody(try JSONSerialization.data(withJSONObject: page)))
        }
        if operationID == "jobArtifact" {
            let parts = URLComponents(string: request.path ?? "")?.path.split(separator: "/") ?? []
            try #require(parts.count == 5)
            let id = String(parts[4]), content = "Recorded log \(id)"
            artifactReads.append(id)
            if failArtifact { failArtifact = false; return (.init(status: .serviceUnavailable), HTTPBody(Data("{}".utf8))) }
            let artifact: [String: Any] = ["kind": "log", "artifactId": id, "jobId": String(parts[2]), "operationId": "20000000-0000-4000-8000-000000000001",
                "content": content, "originalBytes": content.utf8.count, "truncated": false, "treeDigest": NSNull()]
            return (.init(status: .ok, headerFields: [.contentType: "application/json"]), HTTPBody(try JSONSerialization.data(withJSONObject: artifact)))
        }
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

@Test @MainActor func historyPagesStayReadableBeyondOneThousandEventsWithoutLosingLiveMessagesOrFailedReads() async throws {
    let fixture = try NativeFixtures.load(), jobID = try fixture.id("job")
    let directory = FileManager.default.temporaryDirectory.appending(path: "crew-history-pages-" + UUID().uuidString)
    defer { try? FileManager.default.removeItem(at: directory) }
    var snapshot = fixture.snapshots[0].value
    snapshot.cursor = 1_205; snapshot.job.latestEventSequence = 1_205; snapshot.job.revision = 1_205
    // Stored history projection coverage; this does not claim 1,205 model turns.
    let events = (1...1_205).map { sequence in
        Components.Schemas.JobEvent(jobId: jobID, sequence: sequence, provenance: .model, at: Date(timeIntervalSince1970: 0),
            payload: .case1(.init(kind: .message, messageId: "paged-\(sequence)", text: "Recorded message \(sequence)")))
    }
    var wire = try #require(JSONSerialization.jsonObject(with: snapshotData("running")) as? [String: Any])
    var job = try #require(wire["job"] as? [String: Any])
    wire["cursor"] = snapshot.cursor; job["latestEventSequence"] = snapshot.cursor; job["revision"] = snapshot.job.revision; wire["job"] = job
    let http = ScreenHTTP(snapshot: try JSONSerialization.data(withJSONObject: wire), history: events)
    let credentials = CredentialSession(endpoint: try CrewEndpoint("https://crew.example"), vault: ScreenVault(deviceID: try fixture.id("device")))
    let rest = NativeREST(session: credentials, transport: http)
    let journal = try CommandJournal(directory: directory, endpoint: CrewEndpoint("https://crew.example"), deviceID: fixture.id("device"), digest: { _ in String(repeating: "c", count: 64) })
    let model = try JobScreenModel(jobID: jobID, rest: rest, journal: journal, commands: NativeCommands(journal: journal, rest: rest), observer: ScreenObserver())
    await model.refresh()
    var seen = Set<Int>(), reads = 0
    while model.hasMoreHistory && reads < 70 {
        await model.loadHistory(); reads += 1
        try #require(model.error == nil)
        #expect(model.observation.history.count <= 20)
        for event in model.observation.history { seen.insert(event.sequence) }
        #expect(model.observation.snapshot?.messages == snapshot.messages)
        #expect(!model.historyLoading)
    }
    #expect(reads == 61)
    #expect(seen == Set(1...1_205))
    #expect(!model.hasMoreHistory)
    #expect(model.hasPreviousHistory)
    await model.previousHistory()
    #expect(model.observation.history.first?.sequence == 1_181)
    #expect(model.observation.history.last?.sequence == 1_200)
    #expect(model.hasMoreHistory)
    let retained = model.observation.history, retainedAfter = model.historyAfter
    await http.failNextHistoryRead()
    await model.loadHistory()
    #expect(model.error != nil)
    #expect(model.observation.history == retained)
    #expect(model.historyAfter == retainedAfter)
    await model.refresh()
    #expect(model.observation.history == retained)
    #expect(model.observation.snapshot?.messages == snapshot.messages)
    await model.firstHistory()
    #expect(model.historyAfter == 0)
    #expect(model.observation.history.first?.sequence == 1)
    #expect(!model.hasPreviousHistory)
    #expect(model.error == nil)
    let calls = await http.calls
    #expect(calls.allSatisfy { ["job", "jobHistory"].contains($0.operation) })
    #expect(calls.allSatisfy { $0.body == nil })
}

@Test @MainActor func olderArtifactsRemainReadableAfterTheBoundedCacheFills() async throws {
    let directory = FileManager.default.temporaryDirectory.appending(path: "crew-artifact-cache-" + UUID().uuidString)
    defer { try? FileManager.default.removeItem(at: directory) }
    let (model, _, http, _) = try screen(directory)
    let ids = (0..<20).map { _ in UUID().uuidString.lowercased() }
    for id in ids {
        await model.loadArtifact(id)
        try #require(model.error == nil)
        #expect(model.artifacts.count <= 16)
    }
    #expect(model.artifacts.count == 16)
    await model.loadArtifact(ids[0])
    #expect(model.error == nil)
    #expect(model.artifacts.count == 16)
    #expect(await http.artifactReads.filter { $0 == ids[0] }.count == 2)
    await model.loadArtifact(ids[0])
    #expect(await http.artifactReads.count == 21)
    let retained = model.artifacts, extra = UUID().uuidString.lowercased()
    await http.failNextArtifactRead()
    await model.loadArtifact(extra)
    #expect(model.error != nil)
    #expect(model.artifacts == retained)
    await model.loadArtifact(extra)
    #expect(model.error == nil)
    #expect(model.artifacts.count == 16)
    #expect(await http.calls.allSatisfy { $0.operation == "jobArtifact" && $0.body == nil })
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
