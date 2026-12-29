import CrewAPI
import Foundation
import HTTPTypes
import OpenAPIRuntime
import Testing
@testable import CrewCore

private let credentialHash = String(repeating: "a", count: 64)
private let credentialDigest: CommandJournal.Digest = { _ in credentialHash }

private actor TestVault: CrewCredentialVault {
    var stored: StoredEnrollment?
    var writes = 0
    var removals = 0
    var reads = 0
    var failRemoval = false
    private let gate: StorageGate?
    private let readGate: StorageGate?
    init(_ stored: StoredEnrollment? = nil, gate: StorageGate? = nil, readGate: StorageGate? = nil) { self.stored = stored; self.gate = gate; self.readGate = readGate }
    func read(endpoint: CrewEndpoint) async -> StoredEnrollment? {
        reads += 1
        if let readGate { await readGate.pause() }
        return stored
    }
    func write(_ enrollment: StoredEnrollment, endpoint: CrewEndpoint) async {
        if let gate { await gate.pause() }
        stored = enrollment; writes += 1
    }
    func remove(endpoint: CrewEndpoint) throws {
        removals += 1
        if failRemoval { throw CrewFailure.unavailable }
        stored = nil
    }
    func failRemovals() { failRemoval = true }
}

private struct CapturedRequest: Sendable {
    let operation: String
    let path: String?
    let authorization: String?
    let contentLength: String?
    let body: Data?
}
private actor TestHTTP: ClientTransport {
    typealias Handler = @Sendable (CapturedRequest) async throws -> (HTTPResponse, HTTPBody?)
    var calls: [CapturedRequest] = []
    let handler: Handler
    init(_ handler: @escaping Handler) { self.handler = handler }
    func send(_ request: HTTPRequest, body: HTTPBody?, baseURL: URL, operationID: String) async throws -> (HTTPResponse, HTTPBody?) {
        let data: Data?
        if let body { data = try await Data(collecting: body, upTo: operationID == "uploadImage" ? 8 * 1024 * 1024 : 1_048_576) } else { data = nil }
        let call = CapturedRequest(operation: operationID, path: request.path, authorization: request.headerFields[.authorization], contentLength: request.headerFields[.contentLength], body: data)
        calls.append(call)
        return try await handler(call)
    }
}
private func json(_ status: Int = 200, _ data: Data) -> (HTTPResponse, HTTPBody?) {
    (.init(status: .init(code: status), headerFields: [.contentType: "application/json; charset=utf-8"]), HTTPBody(data))
}
private func active(_ fixture: NativeFixtures) throws -> StoredEnrollment {
    let id = try fixture.id("device")
    return .active(.init(bearer: "crewd.\(id)." + String(repeating: "A", count: 43), deviceID: id))
}
private func session(_ vault: TestVault) throws -> CredentialSession {
    CredentialSession(endpoint: try CrewEndpoint("https://crew.example"), vault: vault, digest: credentialDigest, secret: { String(repeating: "A", count: 43) })
}
private func deviceJSON(id: String, name: String = "Fixture phone", revoked: Bool = false) throws -> Data {
    try JSONSerialization.data(withJSONObject: ["deviceId": id, "name": name, "platform": "ios", "createdAt": "2026-12-01T12:00:00.000Z", "lastSeenAt": "2026-12-01T12:00:00.000Z", "revokedAt": revoked ? "2026-12-01T13:00:00.000Z" : NSNull()])
}

private func notificationHint(serverID: String, deviceID: String, jobID: String, version: Any = 1) throws -> NotificationHint {
    try NotificationHint(data: JSONSerialization.data(withJSONObject: ["version": version, "serverId": serverID, "deviceId": deviceID,
        "jobId": jobID, "notificationId": UUID().uuidString.lowercased()]))
}

@Test func notificationTapChecksCurrentServerAndDeviceThenFetchesStateWithoutSendingACommand() async throws {
    let fixture = try NativeFixtures.load(), serverID = UUID().uuidString.lowercased()
    let deviceID = try fixture.id("device"), jobID = try fixture.id("job")
    let snapshot = try #require(fixture.snapshots.first).value
    let url = try #require(Bundle.module.url(forResource: "native", withExtension: "json", subdirectory: "Fixtures"))
    let root = try #require(JSONSerialization.jsonObject(with: Data(contentsOf: url)) as? [String: Any])
    let snapshotData = try JSONSerialization.data(withJSONObject: #require((root["snapshots"] as? [[String: Any]])?.first?["value"]))
    let inboxData = try JSONSerialization.data(withJSONObject: ["serverId": serverID, "items": [], "unreadCount": 0, "next": NSNull()])
    let http = TestHTTP { call in
        #expect(call.body == nil)
        switch call.operation {
        case "notificationInbox": return json(200, inboxData)
        case "job": return json(200, snapshotData)
        default: Issue.record("A notification submitted an unexpected operation"); throw CrewFailure.invalidInput
        }
    }
    let rest = NativeREST(session: try session(TestVault(active(fixture))), transport: http)
    let hint = try notificationHint(serverID: serverID, deviceID: deviceID, jobID: jobID)
    #expect(try await rest.openNotification(hint) == snapshot)
    #expect(await http.calls.map(\.operation) == ["notificationInbox", "job"])
    let foreignDevice = try notificationHint(serverID: serverID, deviceID: UUID().uuidString.lowercased(), jobID: jobID)
    await #expect(throws: CrewFailure.invalidInput) { try await rest.openNotification(foreignDevice) }
    #expect(await http.calls.count == 2)
    let foreignServer = try notificationHint(serverID: UUID().uuidString.lowercased(), deviceID: deviceID, jobID: jobID)
    await #expect(throws: CrewFailure.invalidInput) { try await rest.openNotification(foreignServer) }
    #expect(await http.calls.map(\.operation) == ["notificationInbox", "job", "notificationInbox"])
    #expect(throws: CrewFailure.invalidInput) { try notificationHint(serverID: serverID, deviceID: deviceID, jobID: jobID, version: 2) }
    #expect(throws: CrewFailure.invalidInput) { try notificationHint(serverID: serverID, deviceID: deviceID, jobID: jobID, version: true) }
    #expect(throws: CrewFailure.invalidInput) { try NotificationHint(data: Data(repeating: 32, count: 1_025)) }
}

@Test func notificationTapAfterRevocationClearsCredentialsAndNeverOpensCachedState() async throws {
    let fixture = try NativeFixtures.load(), vault = try TestVault(active(fixture))
    let http = TestHTTP { call in
        #expect(call.operation == "notificationInbox")
        return json(401, Data("{\"error\":\"authentication_required\"}".utf8))
    }
    let rest = NativeREST(session: try session(vault), transport: http)
    let hint = try notificationHint(serverID: UUID().uuidString.lowercased(), deviceID: fixture.id("device"), jobID: fixture.id("job"))
    await #expect(throws: CrewFailure.unauthenticated) { try await rest.openNotification(hint) }
    #expect(await vault.stored == nil)
    #expect(await http.calls.count == 1)
}

@Test func pushRegistrationAndUnreadMarkersUseOnlyTheirAuthenticatedRoutes() async throws {
    let fixture = try NativeFixtures.load(), jobID = try fixture.id("job")
    let http = TestHTTP { call in
        switch call.operation {
        case "registerPush":
            let data = try #require(call.body)
            let object = try #require(JSONSerialization.jsonObject(with: data) as? [String: String])
            #expect(object == ["token": String(repeating: "ab", count: 32), "topic": "com.birbcrew.CrewIOS", "environment": "sandbox"])
            return json(200, Data("{\"registered\":true}".utf8))
        case "unregisterPush": return json(200, Data("{\"registered\":false}".utf8))
        case "markNotificationsRead":
            let value = try CrewJSON.decoder().decode(Components.Schemas.MarkNotificationsRead.self, from: #require(call.body))
            #expect(value.jobId == jobID); #expect(value.through == 7)
            return json(200, try CrewJSON.encoder().encode(value))
        default: Issue.record("Unexpected notification mutation"); throw CrewFailure.invalidInput
        }
    }
    let rest = NativeREST(session: try session(TestVault(active(fixture))), transport: http)
    try await rest.registerPush(token: Data(repeating: 0xab, count: 32), topic: "com.birbcrew.CrewIOS", environment: "sandbox")
    try await rest.unregisterPush()
    #expect(try await rest.markNotificationsRead(jobID: jobID, through: 7).through == 7)
    await #expect(throws: CrewFailure.invalidInput) { try await rest.registerPush(token: Data(repeating: 0xab, count: 32), topic: "other", environment: "sandbox") }
    #expect(await http.calls.map(\.operation) == ["registerPush", "unregisterPush", "markNotificationsRead"])
}

#if DEBUG
@MainActor @Test func deniedPushStillAllowsUnreadUpdatesAndAuthenticatedJobNavigation() async throws {
    let url = try #require(Bundle.module.url(forResource: "native", withExtension: "json", subdirectory: "Fixtures"))
    let directory = FileManager.default.temporaryDirectory.appending(path: "crew-notification-preview-" + UUID().uuidString)
    defer { try? FileManager.default.removeItem(at: directory) }
    let workspace = try PreviewConnection.make(data: Data(contentsOf: url), scenario: "running", directory: directory, hash: credentialDigest)
    await workspace.connect("https://crew.example")
    #expect(workspace.phase == .connected)
    workspace.setPushDelivery(.denied)
    await workspace.refreshNotifications()
    let item = try #require(workspace.notificationInbox?.items.first)
    #expect(workspace.notificationInbox?.unreadCount == 1)
    await workspace.openNotification(item)
    #expect(workspace.notificationNavigation?.jobID == item.jobId)
    #expect(workspace.jobs.first?.desired == .running)
    #expect(workspace.requests.isEmpty)
    #expect(workspace.pushDelivery.description.contains("denied"))
}
#endif

@Test func pairingPersistsBeforeNetworkOmitsBearerAndRecoversLostReply() async throws {
    let vault = TestVault(), credentials = try session(vault)
    let request = try await credentials.preparePairing(invitation: String(repeating: "A", count: 43), name: "Fixture phone", platform: .ios)
    #expect(await vault.writes == 1)
    let failure = TestHTTP { call in
        #expect(call.operation == "pairDevice")
        #expect(call.authorization == nil)
        guard case .pending(let saved) = await vault.stored else { throw CrewFailure.invalidResponse }
        #expect(saved.request.deviceId == request.deviceId)
        #expect(call.body == (try CanonicalCommandJSON.encode(saved.request)))
        #expect(call.body?.range(of: Data(saved.bearer.utf8)) == nil)
        return json(503, Data("{}".utf8))
    }
    let rest = NativeREST(session: credentials, transport: failure)
    await #expect(throws: CrewFailure.unknownOutcome) { try await rest.redeemPreparedPairing() }
    guard case .pending(let pending) = await vault.stored else { Issue.record("Pending identity was lost"); return }
    let reopened = try session(vault)
    let same = try await reopened.preparePairing(invitation: request.invitation, name: request.name, platform: request.platform)
    #expect(try CanonicalCommandJSON.encode(same) == CanonicalCommandJSON.encode(request))
    #expect(await vault.writes == 1)
    let success = TestHTTP { call in
        #expect(call.authorization == nil)
        let sent = try CrewJSON.decoder().decode(Components.Schemas.PairDevice.self, from: #require(call.body))
        return try json(201, deviceJSON(id: sent.deviceId))
    }
    _ = try await NativeREST(session: reopened, transport: success).redeemPreparedPairing()
    #expect(try await reopened.bearer() == pending.bearer)
    #expect(await vault.writes == 2)
    await #expect(throws: CrewFailure.conflict) { try await reopened.preparePairing(invitation: request.invitation, name: request.name, platform: request.platform) }
}

@Test func authenticationFailureClearsSessionAndNeverDispatchesJobControls() async throws {
    let fixture = try NativeFixtures.load(), vault = TestVault(try active(NativeFixtures.load()))
    let credentials = try session(vault)
    let http = TestHTTP { call in
        let id = try fixture.id("device")
        #expect(call.authorization == "Bearer crewd.\(id)." + String(repeating: "A", count: 43))
        return json(401, Data("{\"error\":\"revoked\"}".utf8))
    }
    let rest = NativeREST(session: credentials, transport: http)
    await #expect(throws: CrewFailure.unauthenticated) { try await rest.models() }
    #expect(await vault.removals == 1)
    #expect(await vault.stored == nil)
    await #expect(throws: CrewFailure.unauthenticated) { try await rest.devices() }
    #expect(await http.calls.count == 1)
}

@Test func failedSecureDeletionStillDeniesFurtherRequestsInThisSession() async throws {
    let vault = TestVault(try active(NativeFixtures.load()))
    let denied = try session(vault)
    await vault.failRemovals()
    await denied.invalidate()
    await #expect(throws: CrewFailure.unauthenticated) { try await denied.bearer() }
}

@Test func ownRevocationClearsCredentialsAndUnconfirmedRevocationDoesNotAcknowledge() async throws {
    let fixture = try NativeFixtures.load(), vault = TestVault(try active(NativeFixtures.load()))
    let credentials = try session(vault)
    let wrong = TestHTTP { _ in try json(200, deviceJSON(id: fixture.id("device"))) }
    await #expect(throws: CrewFailure.unknownOutcome) { try await NativeREST(session: credentials, transport: wrong).revokeDevice(fixture.id("device")) }
    #expect(await vault.stored != nil)
    let correct = TestHTTP { _ in try json(200, deviceJSON(id: fixture.id("device"), revoked: true)) }
    _ = try await NativeREST(session: credentials, transport: correct).revokeDevice(fixture.id("device"))
    #expect(await vault.stored == nil)
}

@Test func invitationLostReplyIsDistinctAndNeverRetriedAutomatically() async throws {
    let vault = TestVault(try active(NativeFixtures.load()))
    let http = TestHTTP { _ in json(503, Data("{}".utf8)) }
    let rest = NativeREST(session: try session(vault), transport: http)
    await #expect(throws: CrewFailure.invitationOutcomeUnknown) { try await rest.createInvitation() }
    #expect(await http.calls.count == 1)
}

@Test func generatedClientErrorsNeverExposeCredentialsOrResponseBodies() async throws {
    struct SensitiveFailure: Error, CustomStringConvertible { var description: String { "PRIVATE RESPONSE AND TOKEN" } }
    let vault = TestVault(try active(NativeFixtures.load()))
    let http = TestHTTP { _ in throw SensitiveFailure() }
    do {
        _ = try await NativeREST(session: session(vault), transport: http).models()
        Issue.record("Expected bounded failure")
    } catch {
        #expect(error as? CrewFailure == .unavailable)
        #expect(!String(describing: error).contains("PRIVATE"))
        #expect(!String(describing: error).contains("crewd."))
    }
}

@Test func snapshotTransportChecksRawNullsBeforeGeneratedDecoding() async throws {
    let fixture = try NativeFixtures.load()
    let vault = TestVault(try active(fixture))
    // Generated encoding drops required nullable fields, so it is intentionally malformed wire input.
    let bad = try CrewJSON.encoder().encode(fixture.snapshots[0].value)
    let http = TestHTTP { _ in json(200, bad) }
    await #expect(throws: CrewFailure.invalidResponse) { try await NativeREST(session: session(vault), transport: http).snapshot(jobID: fixture.id("job")) }
}

@Test func responseBudgetIsAppliedBeforeGeneratedDecoding() async throws {
    let vault = TestVault(try active(NativeFixtures.load()))
    let http = TestHTTP { _ in json(200, Data(repeating: 32, count: 8 * 1024 * 1024 + 1)) }
    await #expect(throws: CrewFailure.invalidResponse) { try await NativeREST(session: session(vault), transport: http).models() }
    #if !canImport(Darwin)
    await #expect(throws: CrewFailure.unsupportedPlatform) {
        try await LiveRESTTransport().send(.init(method: .get, scheme: nil, authority: nil, path: "/v1/models"), body: nil, baseURL: #require(URL(string: "https://crew.example")), operationID: "listModels")
    }
    #endif
}

@Test func endpointMismatchCannotReadOrSendTheBearer() async throws {
    let vault = TestVault(try active(NativeFixtures.load()))
    let credentials = try session(vault)
    let http = TestHTTP { _ in throw CrewFailure.invalidResponse }
    let transport = NativeTransport(endpoint: try CrewEndpoint("https://crew.example"), session: credentials, underlying: http)
    await #expect(throws: CrewFailure.invalidInput) {
        try await transport.send(.init(method: .get, scheme: nil, authority: nil, path: "/v1/models"), body: nil, baseURL: #require(URL(string: "https://other.example")), operationID: "listModels")
    }
    #expect(await http.calls.isEmpty)
    #expect(await vault.reads == 0)
}

@Test func commandCoordinatorReconcilesWithGETAndRetriesExactIntentOnlyOnSend() async throws {
    let fixture = try NativeFixtures.load()
    let directory = FileManager.default.temporaryDirectory.appending(path: "crew-native-send-" + UUID().uuidString)
    defer { try? FileManager.default.removeItem(at: directory) }
    let vault = TestVault(try active(fixture)), credentials = try session(vault)
    let journal = try CommandJournal(directory: directory, endpoint: CrewEndpoint("https://crew.example"), deviceID: fixture.id("device"), digest: fixture.digest)
    let body = try CrewJSON.decoder().decode(Components.Schemas.JobCommand.self, from: Data(fixture.command("message").bodyCanonical.utf8))
    let draft = try await journal.prepare(body, jobID: fixture.id("job"))
    let lost = TestHTTP { call in
        json(call.operation == "jobCommandStatus" ? 404 : 503, Data("{}".utf8))
    }
    let first = NativeCommands(journal: journal, rest: NativeREST(session: credentials, transport: lost))
    try await first.reconcile()
    #expect(await lost.calls.isEmpty)
    await #expect(throws: CrewFailure.unknownOutcome) { try await first.sendExplicitly(commandID: draft.commandID) }
    #expect(await journal.allEntries()[0].phase == .dispatchedUnknown)
    try await first.reconcile()
    #expect(await journal.allEntries()[0].phase == .dispatchedUnknown)
    #expect(await lost.calls.map(\.operation) == ["jobCommand", "jobCommandStatus"])
    let accepted = Components.Schemas.CommandReceipt(jobId: try fixture.id("job"), commandId: draft.commandID, deviceId: try fixture.id("device"), admissionSequence: 1, payloadDigest: draft.payloadDigest, outcome: .case1(.init(kind: .admitted)))
    let settled = Components.Schemas.CommandReceipt(jobId: accepted.jobId, commandId: accepted.commandId, deviceId: accepted.deviceId, admissionSequence: 1, payloadDigest: accepted.payloadDigest, outcome: .case2(.init(kind: .applied, eventSequence: 2)))
    let success = TestHTTP { call in
        #expect(call.operation == "jobCommand" || call.operation == "jobCommandStatus")
        if call.operation == "jobCommand" {
            #expect(call.body == draft.exactBody)
            #expect(call.contentLength == String(draft.exactBody.count))
            return try json(202, CrewJSON.encoder().encode(accepted))
        }
        return try json(200, CrewJSON.encoder().encode(settled))
    }
    let reopened = NativeCommands(journal: journal, rest: NativeREST(session: credentials, transport: success))
    #expect(await success.calls.isEmpty)
    _ = try await reopened.sendExplicitly(commandID: draft.commandID)
    try await reopened.reconcile()
    #expect(await journal.allEntries()[0].receipt == settled)
    #expect(await success.calls.map(\.operation) == ["jobCommand", "jobCommandStatus"])
    #expect(await lost.calls.first?.body == success.calls.first?.body)
}

@Test func largeEscapedHistoryPageFitsItsSeparateWireBudget() async throws {
    let fixture = try NativeFixtures.load(), vault = TestVault(try active(NativeFixtures.load()))
    let jobID = try fixture.id("job")
    let events = (1...100).map { n -> [String: Any] in
        ["jobId": jobID, "sequence": n, "provenance": "model", "at": "2026-12-01T12:00:00.000Z",
         "payload": ["kind": "message", "messageId": "model-\(n)", "commandId": NSNull(), "text": String(repeating: "\u{1}", count: 65_536)]]
    }
    let page = try JSONSerialization.data(withJSONObject: ["events": events, "next": NSNull()])
    #expect(page.count > 8 * 1024 * 1024)
    #expect(page.count < 40 * 1024 * 1024)
    let http = TestHTTP { _ in json(200, page) }
    let result = try await NativeREST(session: session(vault), transport: http).history(jobID: jobID)
    #expect(result.events.count == 100)
}

@Test func pendingEnrollmentPreservesUnicodeIntentAndRejectsChangedRequest() async throws {
    let vault = TestVault(), credentials = try session(vault)
    let invitation = String(repeating: "A", count: 43)
    let request = try await credentials.preparePairing(invitation: invitation, name: "Café", platform: .ios)
    await #expect(throws: CrewFailure.conflict) {
        try await credentials.preparePairing(invitation: invitation, name: "Cafe\u{301}", platform: .ios)
    }
    #expect(await vault.writes == 1)
    let same = try await credentials.preparePairing(invitation: invitation, name: "Café", platform: .ios)
    #expect(same.deviceId == request.deviceId)
    await #expect(throws: CrewFailure.invalidInput) {
        try await credentials.preparePairing(invitation: String(repeating: "A", count: 42) + "B", name: "Café", platform: .ios)
    }
    #expect(await vault.writes == 1)
}

private actor StorageGate {
    private var paused = false
    private var waiting: CheckedContinuation<Void, Never>?
    private var observers: [CheckedContinuation<Void, Never>] = []
    func pause() async {
        guard !paused else { return }
        paused = true
        for observer in observers { observer.resume() }
        observers = []
        await withCheckedContinuation { waiting = $0 }
    }
    func waitForWrite() async {
        if paused { return }
        await withCheckedContinuation { observers.append($0) }
    }
    func release() { waiting?.resume(); waiting = nil }
}

@Test func signOutDuringSecureWriteCannotResurrectEnrollment() async throws {
    let gate = StorageGate()
    let pausedVault = TestVault(gate: gate)
    let credentials = try session(pausedVault)
    let task = Task { try await credentials.preparePairing(invitation: String(repeating: "A", count: 43), name: "Fixture phone", platform: .ios) }
    await gate.waitForWrite()
    await #expect(throws: CrewFailure.conflict) {
        try await credentials.preparePairing(invitation: String(repeating: "A", count: 43), name: "Other phone", platform: .ios)
    }
    await credentials.invalidate()
    await gate.release()
    await #expect(throws: CrewFailure.unauthenticated) { try await task.value }
    #expect(await pausedVault.stored == nil)
    #expect(await pausedVault.removals == 2)
}


@Test func agentCreationUsesSavedIdentityAndCannotBeAutomaticallyReposted() async throws {
    let fixture = try NativeFixtures.load(), vault = TestVault(try active(NativeFixtures.load()))
    let directory = FileManager.default.temporaryDirectory.appending(path: "crew-native-agent-" + UUID().uuidString)
    defer { try? FileManager.default.removeItem(at: directory) }
    let recorded = try fixture.command("agent")
    let body = try CrewJSON.decoder().decode(Components.Schemas.CreateMember.self, from: Data(recorded.bodyCanonical.utf8))
    let model = Components.Schemas.QualifiedModel(profileId: body.profile, engine: .pi, provider: .opencodeGo, modelId: .glm5_3, descriptorDigest: String(repeating: "b", count: 64), _protocol: .openaiCompletions, readiness: .ready, checkedAt: Date())
    let journal = try CommandJournal(directory: directory, endpoint: CrewEndpoint("https://crew.example"), deviceID: fixture.id("device"), digest: fixture.digest)
    let draft = try await journal.prepareAgent(requestID: body.requestId, displayName: #require(body.displayName), instructions: body.instructions, model: model)
    #expect(draft.exactBody == Data(recorded.bodyCanonical.utf8))
    #expect(draft.payloadDigest == recorded.payloadDigest)
    let failure = TestHTTP { call in
        #expect(call.operation == "createMember")
        #expect(call.body == draft.exactBody)
        return json(503, Data("{}".utf8))
    }
    let credentials = try session(vault)
    let commands = NativeCommands(journal: journal, rest: NativeREST(session: credentials, transport: failure))
    try await commands.reconcile()
    #expect(await failure.calls.isEmpty)
    await #expect(throws: CrewFailure.unknownOutcome) { try await commands.sendExplicitly(commandID: draft.commandID) }
    try await commands.reconcile()
    #expect(await failure.calls.count == 1)
    #expect(await journal.allEntries()[0].phase == .dispatchedUnknown)
    let member = Components.Schemas.Member(displayName: body.displayName, memberId: try fixture.id("member"), engine: .pi, profile: body.profile, instructions: .init(bytes: body.instructions?.utf8.count ?? 0, digest: try #require(recorded.instructionDigest)))
    let success = TestHTTP { call in
        #expect(call.body == draft.exactBody)
        return try json(201, CrewJSON.encoder().encode(member))
    }
    let retry = NativeCommands(journal: journal, rest: NativeREST(session: credentials, transport: success))
    guard case .agent(let result) = try await retry.sendExplicitly(commandID: draft.commandID) else { Issue.record("Wrong acknowledgement kind"); return }
    #expect(result.memberId == member.memberId)
    try await retry.reconcile()
    #expect(await success.calls.count == 1)
    #expect(await journal.allEntries()[0].member?.memberId == member.memberId)
    #expect(await journal.reconciliationCandidates().isEmpty)
}

@Test func unavailableModelAndInvalidInstructionsCannotCreateAgentDraft() async throws {
    let fixture = try NativeFixtures.load()
    let directory = FileManager.default.temporaryDirectory.appending(path: "crew-native-model-" + UUID().uuidString)
    defer { try? FileManager.default.removeItem(at: directory) }
    let body = try CrewJSON.decoder().decode(Components.Schemas.CreateMember.self, from: Data(fixture.command("agent").bodyCanonical.utf8))
    var model = Components.Schemas.QualifiedModel(profileId: body.profile, engine: .pi, provider: .opencodeGo, modelId: .glm5_3, descriptorDigest: String(repeating: "b", count: 64), _protocol: .openaiCompletions, readiness: .operatorDisabled, checkedAt: Date())
    let store = try CommandJournal(directory: directory, endpoint: CrewEndpoint("https://crew.example"), deviceID: fixture.id("device"), digest: fixture.digest)
    await #expect(throws: CrewFailure.unavailable) { try await store.prepareAgent(requestID: body.requestId, displayName: "Fixture", instructions: nil, model: model) }
    model.readiness = .ready
    await #expect(throws: CrewFailure.invalidInput) { try await store.prepareAgent(requestID: body.requestId, displayName: "Fixture", instructions: "unsupported\rcontrol", model: model) }
    #expect(await store.allEntries().isEmpty)
}

@Test func nativeReadAndDeviceMethodsDecodeGeneratedSuccessResponses() async throws {
    let fixture = try NativeFixtures.load(), vault = TestVault(try active(NativeFixtures.load()))
    let id = try fixture.id("device"), memberID = try fixture.id("member")
    let model = Components.Schemas.QualifiedModel(profileId: "go-" + String(repeating: "d", count: 64), engine: .pi, provider: .opencodeGo, modelId: .glm5_3, descriptorDigest: String(repeating: "b", count: 64), _protocol: .openaiCompletions, readiness: .ready, checkedAt: Date(timeIntervalSince1970: 1_796_169_600))
    let devices = try JSONSerialization.data(withJSONObject: ["devices": [JSONSerialization.jsonObject(with: deviceJSON(id: id))]])
    let members = try JSONSerialization.data(withJSONObject: ["apiVersion": "1", "members": [["memberId": memberID, "engine": "pi", "profile": model.profileId, "displayName": "Fixture agent"]], "next": NSNull()])
    let url = try #require(Bundle.module.url(forResource: "native", withExtension: "json", subdirectory: "Fixtures"))
    let root = try #require(JSONSerialization.jsonObject(with: Data(contentsOf: url)) as? [String: Any])
    let snapshot = try JSONSerialization.data(withJSONObject: #require((root["snapshots"] as? [[String: Any]])?.first?["value"]))
    let artifact = try JSONSerialization.data(withJSONObject: #require((root["artifacts"] as? [[String: Any]])?.first))
    let http = TestHTTP { call in
        #expect(call.authorization != nil)
        switch call.operation {
        case "listModels": return try json(200, CrewJSON.encoder().encode(Components.Schemas.ListModelsResponse(models: [model])))
        case "listDevices": return json(200, devices)
        case "listMembers": return json(200, members)
        case "job": return json(200, snapshot)
        case "jobArtifact": return json(200, artifact)
        case "createPairing": return json(201, Data(("{\"invitation\":\"" + String(repeating: "A", count: 43) + "\",\"expiresAt\":\"2026-12-01T12:10:00.000Z\"}").utf8))
        case "registerPush": return json(200, Data("{\"registered\":true}".utf8))
        case "unregisterPush": return json(200, Data("{\"registered\":false}".utf8))
        default: throw CrewFailure.invalidResponse
        }
    }
    let rest = NativeREST(session: try session(vault), transport: http)
    #expect(try await rest.models().first?.modelId == .glm5_3)
    #expect(try await rest.devices().first?.deviceId == id)
    #expect(try await rest.members().members.first?.memberId == memberID)
    #expect(try await rest.snapshot(jobID: fixture.id("job")).cursor == 40)
    _ = try await rest.artifact(jobID: fixture.id("job"), artifactID: "10000000-0000-4000-8000-000000000008")
    #expect(try await rest.createInvitation().invitation == String(repeating: "A", count: 43))
    try await rest.registerPush(.init(token: String(repeating: "a", count: 64), topic: .com_birbcrew_CrewIOS, environment: .sandbox))
    try await rest.unregisterPush()
    #expect(await http.calls.count == 8)
}

@Test func pushConfirmationMustMatchTheRequestedDirection() async throws {
    let vault = TestVault(try active(NativeFixtures.load()))
    let http = TestHTTP { call in json(200, Data((call.operation == "registerPush" ? "{\"registered\":false}" : "{\"registered\":true}").utf8)) }
    let rest = NativeREST(session: try session(vault), transport: http)
    await #expect(throws: CrewFailure.unknownOutcome) { try await rest.registerPush(.init(token: String(repeating: "a", count: 64), topic: .com_birbcrew_CrewIOS, environment: .sandbox)) }
    await #expect(throws: CrewFailure.unknownOutcome) { try await rest.unregisterPush() }
}

@Test func agentAcknowledgementSurvivesJournalReopen() async throws {
    let fixture = try NativeFixtures.load()
    let directory = FileManager.default.temporaryDirectory.appending(path: "crew-agent-reopen-" + UUID().uuidString)
    defer { try? FileManager.default.removeItem(at: directory) }
    let body = try CrewJSON.decoder().decode(Components.Schemas.CreateMember.self, from: Data(fixture.command("agent").bodyCanonical.utf8))
    let model = Components.Schemas.QualifiedModel(profileId: body.profile, engine: .pi, provider: .opencodeGo, modelId: .glm5_3, descriptorDigest: String(repeating: "b", count: 64), _protocol: .openaiCompletions, readiness: .ready, checkedAt: Date())
    func persist() async throws {
        let store = try CommandJournal(directory: directory, endpoint: CrewEndpoint("https://crew.example"), deviceID: fixture.id("device"), digest: fixture.digest)
        let entry = try await store.prepareAgent(requestID: body.requestId, displayName: #require(body.displayName), instructions: body.instructions, model: model)
        _ = try await store.beginExplicitDispatch(commandID: entry.commandID)
        let member = Components.Schemas.Member(displayName: body.displayName, memberId: try fixture.id("member"), engine: .pi, profile: body.profile, instructions: .init(bytes: body.instructions?.utf8.count ?? 0, digest: try #require(fixture.command("agent").instructionDigest)))
        try await store.acknowledge(.agent(member), commandID: entry.commandID)
    }
    try await persist()
    let reopened = try CommandJournal(directory: directory, endpoint: CrewEndpoint("https://crew.example"), deviceID: fixture.id("device"), digest: fixture.digest)
    #expect(await reopened.allEntries()[0].member?.profile == body.profile)
    #expect(await reopened.allEntries()[0].phase == .acknowledged)
    #expect(await reopened.reconciliationCandidates().isEmpty)
    try await reopened.forgetSettled()
    #expect(await reopened.allEntries().isEmpty)
}

@Test func redundantPairingCannotInvalidateAnInFlightCredentialRead() async throws {
    let fixture = try NativeFixtures.load(), gate = StorageGate()
    let vault = TestVault(try active(fixture), readGate: gate)
    let credentials = try session(vault)
    let read = Task { try await credentials.bearer() }
    await gate.waitForWrite()
    await #expect(throws: CrewFailure.conflict) {
        try await credentials.preparePairing(invitation: String(repeating: "A", count: 43), name: "Fixture phone", platform: .ios)
    }
    await gate.release()
    #expect(try await read.value.hasPrefix("crewd."))
    #expect(await vault.writes == 0)
    #expect(await vault.removals == 0)
}

@Test func lateUnauthorizedResponseCannotEraseANewerEnrollment() async throws {
    let vault = TestVault(try active(NativeFixtures.load()))
    let authority = try session(vault), gate = StorageGate()
    let http = TestHTTP { _ in await gate.pause(); return json(401, Data("{}".utf8)) }
    let rest = NativeREST(session: authority, transport: http)
    let old = Task { try await rest.models() }
    await gate.waitForWrite()
    await authority.invalidate()
    let request = try await authority.preparePairing(invitation: String(repeating: "A", count: 43), name: "Fresh phone", platform: .ios)
    let device = try CrewJSON.decoder().decode(Components.Schemas.Device.self, from: deviceJSON(id: request.deviceId, name: "Fresh phone"))
    try await authority.finishPairing(device)
    let token = try await authority.bearer(), removals = await vault.removals
    await gate.release()
    await #expect(throws: CrewFailure.conflict) { try await old.value }
    #expect(try await authority.bearer() == token)
    #expect(await vault.removals == removals)
}

@Test func savedCommandsAndReceiptsCannotUseADifferentEnrolledDevice() async throws {
    let fixture = try NativeFixtures.load()
    let directory = FileManager.default.temporaryDirectory.appending(path: "crew-device-binding-" + UUID().uuidString)
    defer { try? FileManager.default.removeItem(at: directory) }
    let vault = TestVault(try active(fixture)), credentials = try session(vault)
    let journal = try CommandJournal(directory: directory, endpoint: CrewEndpoint("https://crew.example"), deviceID: fixture.id("device"), digest: fixture.digest)
    let body = try CrewJSON.decoder().decode(Components.Schemas.JobCommand.self, from: Data(fixture.command("message").bodyCanonical.utf8))
    let draft = try await journal.prepare(body, jobID: fixture.id("job"))
    _ = try await journal.beginExplicitDispatch(commandID: draft.commandID)
    await credentials.invalidate()
    let request = try await credentials.preparePairing(invitation: String(repeating: "A", count: 43), name: "Fresh phone", platform: .ios)
    try await credentials.finishPairing(CrewJSON.decoder().decode(Components.Schemas.Device.self, from: deviceJSON(id: request.deviceId, name: "Fresh phone")))
    let http = TestHTTP { _ in Issue.record("A previous device's saved intent reached transport"); return json(503, Data("{}".utf8)) }
    let commands = NativeCommands(journal: journal, rest: NativeREST(session: credentials, transport: http))
    await #expect(throws: CrewFailure.conflict) { try await commands.sendExplicitly(commandID: draft.commandID) }
    await #expect(throws: CrewFailure.conflict) { try await commands.reconcile() }
    #expect(await http.calls.isEmpty)
    #expect(await journal.allEntries()[0].phase == .dispatchedUnknown)
    #expect(try await credentials.deviceID() == request.deviceId)
}

@Test func generatedImageUploadPreservesBinaryAndDeviceAuthorizationAboveJSONLimit() async throws {
    let fixture = try NativeFixtures.load(), enrollment = try active(fixture)
    let key = UUID().uuidString.lowercased(), id = UUID().uuidString.lowercased()
    let png = Data([137,80,78,71,13,10,26,10]) + Data(repeating: 0xff, count: 1_048_577)
    let http = TestHTTP { call in
        #expect(call.operation == "uploadImage")
        #expect(call.path == "/v1/image-inputs")
        #expect(call.authorization?.hasPrefix("Bearer crewd.") == true)
        #expect(call.contentLength == String(png.count))
        #expect(call.body == png)
        return json(201, try JSONSerialization.data(withJSONObject: ["id": id, "digest": credentialHash,
            "expiresAt": "2026-12-01T12:00:00.000Z"]))
    }
    let rest = NativeREST(session: try session(TestVault(enrollment)), transport: http)
    #expect(try await rest.uploadImage(png, key: key).id == id)
}

@Test func contentDownloadRejectsMislabeledAndTruncatedBodiesAndOwnedExpiry() async throws {
    let fixture = try NativeFixtures.load(), enrollment = try active(fixture)
    let result = Components.Schemas.GenerateImageResponse(id: UUID().uuidString.lowercased(), memberId: UUID().uuidString.lowercased(),
        batchId: UUID().uuidString.lowercased(), candidateIds: (0..<4).map { _ in UUID().uuidString.lowercased() }, slot: 0, repeatAction: .generate, thumbnail: nil, summary: nil, status: .succeeded, settings: .init(width: 96, height: 64, steps: 8, seed: 42), evidence: "result_verified", digest: credentialHash, bytes: 80)
    for media in ["image/png", "application/json"] {
        let rest = NativeREST(session: try session(TestVault(enrollment)), transport: TestHTTP { call in
            #expect(call.operation == "imageContent")
            return (.init(status: .ok, headerFields: [.contentType: media, .contentLength: "80"]),
                    HTTPBody(Data([137,80,78,71,13,10,26,10])))
        })
        await #expect(throws: CrewFailure.invalidResponse) { try await rest.imageContent(result) }
    }
    let expired = NativeREST(session: try session(TestVault(enrollment)), transport: TestHTTP { _ in
        json(410, Data("{\"error\":\"expired\"}".utf8))
    })
    await #expect(throws: CrewFailure.cursorExpired) { try await expired.imageContent(result) }
}

@Test func imageAdmissionDistinguishesDefiniteRefusalFromUnknownWrite() async throws {
    let fixture = try NativeFixtures.load(), enrollment = try active(fixture)
    let member = UUID().uuidString.lowercased()
    let body = Components.Schemas.GenerateImageBody(id: UUID().uuidString.lowercased(), operation: .generate,
        prompt: "fixture", settings: .init(width: 96, height: 64), inputIds: [])
    for (code, data, expected) in [(400, Data(#"{"error":"invalid_settings"}"#.utf8), CrewFailure.invalidInput),
                                    (503, Data(#"{"error":"retry_same_request"}"#.utf8), CrewFailure.unknownOutcome),
                                    (400, Data("broken".utf8), CrewFailure.unknownOutcome)] {
        let rest = NativeREST(session: try session(TestVault(enrollment)), transport: TestHTTP { call in
            #expect(call.path == "/v1/members/" + member + "/images")
            return json(code, data)
        })
        await #expect(throws: expected) { try await rest.generateImage(member: member, body) }
    }
}

@Test func hostedConversationUsesTheSelectedEngineAndReconcilesWithARead() async throws {
    let fixture = try NativeFixtures.load()
    let directory = FileManager.default.temporaryDirectory.appending(path: UUID().uuidString)
    defer { try? FileManager.default.removeItem(at: directory) }
    let credentials = try session(TestVault(try active(fixture)))
    let journal = try CommandJournal(directory: directory, endpoint: await credentials.endpoint, deviceID: fixture.id("device"), digest: { _ in String(repeating: "a", count: 64) })
    let request = UUID().uuidString.lowercased(), conversation = UUID().uuidString.lowercased()
    let member = try fixture.id("member")
    let entry = try await journal.prepareMember(requestID: request, displayName: "Writer", profile: "hosted.v1", engine: .claude, instructions: nil)
    let create = try CrewJSON.decoder().decode(Components.Schemas.CreateMember.self, from: entry.exactBody)
    #expect(create.engine == .claude)
    let response = try JSONSerialization.data(withJSONObject: ["conversationId":conversation,"requestId":request,"status":"completed","reply":"done"])
    let http = TestHTTP { call in
        if call.operation == "sendHostedTurn" {
            #expect(call.body == Data(#"{"text":"hello"}"#.utf8))
            return json(202, response)
        }
        #expect(call.operation == "hostedTurn")
        #expect(call.body == nil)
        return json(200, response)
    }
    let rest = NativeREST(session: credentials, transport: http)
    #expect(try await rest.hostedTurn(member: member, conversation: conversation, request: request, text: "hello").reply == "done")
    #expect(try await rest.hostedTurn(member: member, conversation: conversation, request: request).status == .completed)
}

@MainActor @Test func imageDraftReplaysAfterUploadWindowAndReleasesAfterAcceptance() async throws {
    let fixture = try NativeFixtures.load(), vault = TestVault(try active(fixture))
    let directory = FileManager.default.temporaryDirectory.appending(path: UUID().uuidString)
    defer { try? FileManager.default.removeItem(at: directory) }
    let member = UUID().uuidString.lowercased(), id = UUID().uuidString.lowercased()
    let request = Components.Schemas.GenerateImageBody(id: id, operation: .edit, prompt: "fixture", settings: .init(), inputIds: [])
    let input = UUID().uuidString.lowercased()
    let upload = try JSONSerialization.data(withJSONObject: ["id": input, "digest": credentialHash,
        "expiresAt": "2030-12-01T12:00:00.000Z"])
    // End the first workspace lifetime so the simulated relaunch can lock its journal.
    do {
        let first = CrewWorkspace(vault: vault, directory: directory, transport: TestHTTP { call in
            if call.operation == "uploadImage" { return json(201, upload) }
            if call.operation == "generateImage" { return json(503, Data(#"{"error":"retry_same_request"}"#.utf8)) }
            throw CrewFailure.unavailable
        }, hash: credentialDigest)
        await first.connect("https://crew.example")
        await #expect(throws: CrewFailure.unknownOutcome) { try await first.submitImage(member: member, request, images: [Data([137,80,78,71])]) }
        var draft = try #require(try await first.savedImageDraft(member: member))
        #expect(draft.pending && draft.generationAttempted)
        draft.created = Date().addingTimeInterval(-7200)
        draft.inputs[0].upload?.expiresAt = .distantPast
        try JSONEncoder().encode(draft).write(to: directory.appending(path: "image-" + credentialHash + ".json"))
    }
    // The wire receipt requires explicit nulls for fields without a value yet.
    let response = try JSONSerialization.data(withJSONObject: [
        "id": id, "memberId": member, "batchId": id,
        "candidateIds": [id] + (0..<3).map { _ in UUID().uuidString.lowercased() }, "slot": 0,
        "repeatAction": "edit", "thumbnail": NSNull(), "summary": NSNull(), "status": "waiting",
        "settings": ["width": 64, "height": 64], "evidence": NSNull(), "digest": NSNull(), "bytes": NSNull(),
    ] as [String: Any])
    let http = TestHTTP { call in
        guard call.operation == "generateImage" else { throw CrewFailure.unavailable }
        let replay = try JSONDecoder().decode(Components.Schemas.GenerateImageBody.self, from: #require(call.body))
        #expect(replay.id == id && replay.inputIds == [input])
        return json(202, response)
    }
    let restored = CrewWorkspace(vault: vault, directory: directory, transport: http, hash: credentialDigest)
    await restored.connect("https://crew.example")
    try #require(restored.phase == .connected)
    try await restored.submitImage(member: member, nil)
    #expect(try await restored.savedImageDraft(member: member) == nil)
    #expect(await http.calls.filter { $0.operation == "generateImage" }.count == 1)
}

@MainActor @Test func imageCapacityLeavesEditableDraftAndReusesUploadedInputs() async throws {
    let fixture = try NativeFixtures.load(), vault = TestVault(try active(fixture))
    let directory = FileManager.default.temporaryDirectory.appending(path: UUID().uuidString)
    defer { try? FileManager.default.removeItem(at: directory) }
    let member = UUID().uuidString.lowercased(), input = UUID().uuidString.lowercased()
    let receipt = try JSONSerialization.data(withJSONObject: ["id": input, "digest": credentialHash,
        "expiresAt": "2030-12-01T12:00:00.000Z"])
    let http = TestHTTP { call in
        switch call.operation {
        case "uploadImage": return json(201, receipt)
        case "generateImage": return json(429, Data(#"{"error":"capacity"}"#.utf8))
        default: throw CrewFailure.unavailable
        }
    }
    let workspace = CrewWorkspace(vault: vault, directory: directory, transport: http, hash: credentialDigest)
    await workspace.connect("https://crew.example")
    let images = [Data([137,80,78,71,13,10,26,10])]
    for _ in 0..<2 {
        let request = Components.Schemas.GenerateImageBody(id: UUID().uuidString.lowercased(), operation: .edit,
            prompt: "fixture", settings: .init(), inputIds: [])
        await #expect(throws: CrewWorkspace.ImageCapacity.generation) {
            try await workspace.submitImage(member: member, request, images: images)
        }
        let saved = try #require(try await workspace.savedImageDraft(member: member))
        #expect(!saved.pending)
        #expect(saved.request.id == request.id && saved.request.inputIds == [input])
    }
    #expect(await http.calls.filter { $0.operation == "uploadImage" }.count == 1)
    #expect(await http.calls.filter { $0.operation == "generateImage" }.count == 2)
}

@MainActor @Test func uploadCapacityKeepsInputsEditableBeforeGeneration() async throws {
    let fixture = try NativeFixtures.load(), vault = TestVault(try active(fixture))
    let directory = FileManager.default.temporaryDirectory.appending(path: UUID().uuidString)
    defer { try? FileManager.default.removeItem(at: directory) }
    let member = UUID().uuidString.lowercased()
    let gate = StorageGate()
    let http = TestHTTP { call in
        if call.operation == "uploadImage" {
            await gate.pause()
            return json(429, Data(#"{"error":"capacity"}"#.utf8))
        }
        throw CrewFailure.unavailable
    }
    let workspace = CrewWorkspace(vault: vault, directory: directory, transport: http, hash: credentialDigest)
    await workspace.connect("https://crew.example")
    let request = Components.Schemas.GenerateImageBody(id: UUID().uuidString.lowercased(), operation: .edit,
        prompt: "fixture", settings: .init(), inputIds: [])
    let images = [Data([137,80,78,71,13,10,26,10])]
    await #expect(throws: CrewWorkspace.ImageCapacity.inputs) {
        try await workspace.submitImage(member: member, request, images: [Data()])
    }
    let sending = Task { try await workspace.submitImage(member: member, request, images: images) }
    await gate.waitForWrite()
    await #expect(throws: CrewFailure.conflict) {
        try await workspace.submitImage(member: member, request, images: images)
    }
    await gate.release()
    await #expect(throws: CrewWorkspace.ImageCapacity.upload) { try await sending.value }
    let saved = try #require(try await workspace.savedImageDraft(member: member))
    #expect(!saved.pending && !saved.generationAttempted && saved.images == images)
    #expect(await http.calls.allSatisfy { $0.operation != "generateImage" })
}
