import AGUICore
import CrewAPI
import Foundation
import Testing
@testable import CrewCore

struct NativeFixtures: Decodable, Sendable {
    struct Snapshot: Decodable, Sendable { let name: String; let value: Components.Schemas.JobSnapshot }
    struct Command: Decodable, Sendable { let name: String; let bodyCanonical: String; let payloadCanonical: String; let payloadDigest: String; let instructionDigest: String? }
    let version: Int
    let ids: [String: String]
    let snapshots: [Snapshot]
    let events: [Components.Schemas.JobEvent]
    let commands: [Command]
    let artifacts: [Components.Schemas.JobArtifact]
    let notifications: Components.Schemas.NotificationInbox
    static func load() throws -> Self {
        let url = try #require(Bundle.module.url(forResource: "native", withExtension: "json", subdirectory: "Fixtures"))
        return try CrewJSON.decoder().decode(Self.self, from: Data(contentsOf: url))
    }
    func id(_ name: String) throws -> String { try #require(ids[name]) }
    func command(_ name: String) throws -> Command { try #require(commands.first { $0.name == name }) }
    var digest: CommandJournal.Digest {
        let values = Dictionary(uniqueKeysWithValues: commands.map { (Data($0.payloadCanonical.utf8), $0.payloadDigest) })
        return { data in
            guard let digest = values[data] else { throw CrewFailure.invalidInput }
            return digest
        }
    }
}

@Test func sharedContractSnapshotsDecodeAndValidate() throws {
    let fixture = try NativeFixtures.load()
    #expect(fixture.version == 1)
    #expect(fixture.snapshots.count == 19)
    #expect(fixture.notifications.unreadCount == 1)
    #expect(fixture.notifications.items.first?.kind == .question)
    #expect(fixture.notifications.items.first?.read == false)
    #expect(try ContractValidation.identifier(fixture.notifications.serverId) == fixture.notifications.serverId)
    for snapshot in fixture.snapshots {
        try ContractValidation.snapshot(snapshot.value, jobID: fixture.id("job"))
        let roundtrip = try CrewJSON.decoder().decode(Components.Schemas.JobSnapshot.self, from: CrewJSON.encoder().encode(snapshot.value))
        #expect(roundtrip == snapshot.value)
    }
    #expect(fixture.events.count == 2)
    #expect(fixture.artifacts.count == 6)
}

@Test func publishedAGUIDecoderReadsRecordedSnapshotFrame() throws {
    let url = try #require(Bundle.module.url(forResource: "snapshot", withExtension: "sse", subdirectory: "Fixtures"))
    let frame = try String(contentsOf: url, encoding: .utf8)
    let dataLine = try #require(frame.split(separator: "\n").first { $0.hasPrefix("data: ") })
    let event = try AGUIEventDecoder().decode(Data(dataLine.dropFirst(6).utf8))
    let snapshot = try #require(event as? StateSnapshotEvent)
    let value = try CrewJSON.decoder().decode(Components.Schemas.JobSnapshot.self, from: snapshot.snapshot)
    #expect(value.cursor == 40)
    try ContractValidation.snapshot(value, jobID: value.job.jobId)
}

@Test func sharedWatchSnapshotKeepsItsBudgetAndStopReasonAcrossRESTAndAGUI() throws {
    let fixture = try NativeFixtures.load()
    let expected = try #require(fixture.snapshots.first { $0.name == "watch-budget-wait" }?.value)
    let watch = try #require(expected.watch)
    #expect(watch.lastRepairOutcome == .toolLimit)
    guard case .case5(let budget) = watch.repair else { Issue.record("Missing repair budget state"); return }
    #expect(budget.at > watch.nextCheckAt)
    let url = try #require(Bundle.module.url(forResource: "watch-status", withExtension: "sse", subdirectory: "Fixtures"))
    let frame = try String(contentsOf: url, encoding: .utf8)
    let line = try #require(frame.split(separator: "\n").first { $0.hasPrefix("data: ") })
    let event = try AGUIEventDecoder().decode(Data(line.dropFirst(6).utf8))
    let snapshot = try #require(event as? StateSnapshotEvent)
    let actual = try CrewJSON.decoder().decode(Components.Schemas.JobSnapshot.self, from: snapshot.snapshot)
    #expect(actual == expected)
    try ContractValidation.snapshot(actual, jobID: fixture.id("job"))
}

@Test func canonicalEncodingMatchesTypeScriptAndPreservesExactText() throws {
    let fixture = try NativeFixtures.load()
    for command in fixture.commands {
        #expect(try CanonicalCommandJSON.normalize(Data(command.bodyCanonical.utf8)) == Data(command.bodyCanonical.utf8))
    }
    let command = try CrewJSON.decoder().decode(Components.Schemas.JobCommand.self, from: Data(fixture.command("message").bodyCanonical.utf8))
    #expect(try CanonicalCommandJSON.encode(command) == Data(fixture.command("message").bodyCanonical.utf8))
    let composed = try CanonicalCommandJSON.normalize(Data("{\"text\":\"é\"}".utf8))
    let decomposed = try CanonicalCommandJSON.normalize(Data("{\"text\":\"e\u{301}\"}".utf8))
    #expect(composed != decomposed)
    for invalid in ["9007199254740991.1", "9007199254740992", "1.5", "{\"é\":1}"] {
        #expect(throws: CrewFailure.invalidInput) { try CanonicalCommandJSON.normalize(Data(invalid.utf8)) }
    }
    #expect(try CanonicalCommandJSON.normalize(Data("1.20e2".utf8)) == Data("120".utf8))
    #expect(try CanonicalCommandJSON.normalize(Data("-0".utf8)) == Data("0".utf8))
    #if canImport(CryptoKit)
    for command in fixture.commands { #expect(try CommandDigest.sha256(Data(command.payloadCanonical.utf8)) == command.payloadDigest) }
    #endif
}

@Test func recoveryCannotOfferDuplicateWorkWithoutTerminationProof() throws {
    let fixture = try NativeFixtures.load()
    var snapshot = try #require(fixture.snapshots.first { $0.name == "recovery" }).value
    guard case .RecoveryCard(let card) = snapshot.cards[0] else { Issue.record("Missing recovery card"); return }
    let fields = RecoveryFields(card)
    #expect(!fields.terminationProven)
    #expect(fields.dispositions == [RecoveryChoice.retainUncertaintyAndStop.rawValue])
    let raw = try CrewJSON.encoder().encode(snapshot)
    let text = try #require(String(data: raw, encoding: .utf8))
    let unsafe = text.replacingOccurrences(of: "retain_uncertainty_and_stop", with: "authorize_linked_operation")
    snapshot = try CrewJSON.decoder().decode(Components.Schemas.JobSnapshot.self, from: Data(unsafe.utf8))
    #expect(throws: CrewFailure.invalidResponse) { try ContractValidation.snapshot(snapshot, jobID: fixture.id("job")) }
}

@Test func linkedConsentEchoesTheDisplayedScopeAndRejectsADifferentArtifact() throws {
    let fixture = try NativeFixtures.load()
    let snapshot = try #require(fixture.snapshots.first { $0.name == "recovery-linked" }).value
    guard case .RecoveryCard(let card) = snapshot.cards[0] else { Issue.record("Missing linked recovery"); return }
    let offered = try #require(RecoveryFields(card).linkedScope)
    try ContractValidation.snapshot(snapshot, jobID: fixture.id("job"))
    #expect(throws: CrewFailure.invalidInput) { try JobActions.recover(card, choice: .authorizeLinkedOperation, acknowledged: false) }
    let action = try JobActions.recover(card, choice: .authorizeLinkedOperation, acknowledged: true)
    try JobActions.validate(action, snapshot: snapshot)
    #expect(try CanonicalCommandJSON.encode(action) == Data(fixture.command("linked").payloadCanonical.utf8))
    guard case .RecoveryResolution(.case1(var decision)) = action else { Issue.record("Missing scoped consent"); return }
    decision.scopeDigest = String(repeating: "f", count: 64)
    #expect(throws: CrewFailure.conflict) { try JobActions.validate(.RecoveryResolution(.case1(decision)), snapshot: snapshot) }
    decision.scopeDigest = offered.scopeDigest; decision.scopeArtifactId = UUID().uuidString.lowercased()
    #expect(throws: CrewFailure.conflict) { try JobActions.validate(.RecoveryResolution(.case1(decision)), snapshot: snapshot) }
    guard case .case5(let scope) = fixture.artifacts[2] else { Issue.record("Missing scope artifact"); return }
    try ContractValidation.artifact(.case5(scope), jobID: fixture.id("job"), artifactID: scope.artifactId)
    #expect(scope.scopeDigest == offered.scopeDigest)
    var invalid = snapshot
    guard case .case2(var wire) = card else { Issue.record("Missing proven recovery"); return }
    wire.linkedScope = .case1(.init(kind: .unavailable, reason: .cleanupPending))
    invalid.cards[0] = .RecoveryCard(.case2(wire))
    #expect(throws: CrewFailure.invalidResponse) { try ContractValidation.snapshot(invalid, jobID: fixture.id("job")) }
    let missingGuard = Data("{\"kind\":\"recovery_scope\",\"treeDigest\":null,\"request\":{\"kind\":\"write\"}}".utf8)
    #expect(throws: CrewFailure.invalidResponse) { try NativeWire.validateResponse(missingGuard, operationID: "jobArtifact") }
}

@Test func projectionAndIdentityBoundsAreEnforced() throws {
    let fixture = try NativeFixtures.load()
    var snapshot = fixture.snapshots[0].value
    snapshot.cursor += 1
    #expect(throws: CrewFailure.invalidResponse) { try ContractValidation.snapshot(snapshot, jobID: fixture.id("job")) }
    snapshot = fixture.snapshots[0].value
    snapshot.messages.append(snapshot.messages[0])
    #expect(throws: CrewFailure.invalidResponse) { try ContractValidation.snapshot(snapshot, jobID: fixture.id("job")) }
    snapshot = fixture.snapshots[0].value
    snapshot.messages = (0..<100).map { n in .init(messageId: String(n), role: .model, text: String(repeating: "x", count: 65_536), phase: .committed, truncated: false) }
    #expect(throws: CrewFailure.invalidResponse) { try ContractValidation.snapshot(snapshot, jobID: fixture.id("job")) }
}

@Test func endpointRequiresTLSAndExplicitLocalFixtures() throws {
    for url in ["http://crew.example", "http://127.0.0.1", "https://name:secret@crew.example", "https://crew.example/prefix", "https://crew.example?secret=x"] {
        #expect(throws: CrewFailure.invalidEndpoint) { try CrewEndpoint(url) }
    }
    #expect(try CrewEndpoint("http://127.0.0.1:8080", allowLoopbackFixture: true).url.scheme == "http")
    #expect(throws: CrewFailure.invalidEndpoint) { try CrewEndpoint("http://crew.example", allowLoopbackFixture: true) }
}

@Test func nativeWireRequiresNullableFieldsAndBoundsInput() throws {
    let fixture = try NativeFixtures.load()
    let snapshot = fixture.snapshots[0].value
    let encoded = try CrewJSON.encoder().encode(snapshot)
    // Generated Encodable omits nils; a server response must still include required nulls.
    #expect(throws: CrewFailure.invalidResponse) { try NativeWire.snapshot(encoded, jobID: snapshot.job.jobId) }
    let url = try #require(Bundle.module.url(forResource: "native", withExtension: "json", subdirectory: "Fixtures"))
    let root = try #require(JSONSerialization.jsonObject(with: Data(contentsOf: url)) as? [String: Any])
    let snapshots = try #require(root["snapshots"] as? [[String: Any]])
    let wire = try JSONSerialization.data(withJSONObject: #require(snapshots.first?["value"]))
    #expect(try NativeWire.snapshot(wire, jobID: snapshot.job.jobId) == snapshot)
    #expect(throws: CrewFailure.capacity) { try NativeWire.snapshot(Data(repeating: 32, count: 8 * 1024 * 1024 + 1), jobID: snapshot.job.jobId) }
}

@Test func identifiersFollowTheSharedUUIDContract() throws {
    #expect(try ContractValidation.identifier("FFFFFFFF-FFFF-FFFF-FFFF-FFFFFFFFFFFF") == "ffffffff-ffff-ffff-ffff-ffffffffffff")
    #expect(try ContractValidation.identifier("00000000-0000-0000-0000-000000000000") == "00000000-0000-0000-0000-000000000000")
    #expect(throws: CrewFailure.invalidResponse) { try ContractValidation.identifier("10000000-0000-9000-8000-000000000001") }
    #expect(throws: CrewFailure.invalidResponse) { try ContractValidation.identifier("10000000-0000-4000-0000-000000000001") }
}

@Test func issueReadContractPreservesRepositoryIdentityAndRejectsInvalidScope() throws {
    func decode(_ owner: String, _ number: String) throws -> Components.Schemas.CodingToolRequest {
        let json = "{\"kind\":\"read_github_issue\",\"repository\":{\"host\":\"github.com\",\"owner\":\"\(owner)\",\"name\":\"widget\"},\"number\":\(number)}"
        return try CrewJSON.decoder().decode(Components.Schemas.CodingToolRequest.self, from: Data(json.utf8))
    }
    let request = try decode("acme", "17")
    try ContractValidation.codingRequest(request)
    guard case .case7(let issue) = request else { Issue.record("Expected a GitHub issue read"); return }
    #expect(issue.repository.owner == "acme")
    #expect(issue.number == 17)
    for owner in ["..", "Acme", "acme/other"] {
        #expect(throws: (any Error).self) { try ContractValidation.codingRequest(decode(owner, "17")) }
    }
    for number in ["0", "9007199254740992"] {
        #expect(throws: (any Error).self) { try ContractValidation.codingRequest(decode("acme", number)) }
    }
}

@Test func repositoryFetchContractPreservesBranchesAndRejectsExpandedScope() throws {
    func decode(_ branch: String, transport: String = "ssh") throws -> Components.Schemas.CodingToolRequest {
        let value: [String: Any] = ["kind": "fetch_repository", "repository": ["host": "github.com", "owner": "acme", "name": "widget"],
                                    "branch": branch, "transport": transport]
        return try CrewJSON.decoder().decode(Components.Schemas.CodingToolRequest.self, from: JSONSerialization.data(withJSONObject: value))
    }
    let request = try decode("feature/e\u{301}-🪶")
    try ContractValidation.codingRequest(request)
    guard case .case8(let fetch) = request else { Issue.record("Expected a repository fetch"); return }
    #expect(fetch.branch == "feature/e\u{301}-🪶")
    try ContractValidation.codingRequest(decode(String(repeating: "🪶", count: 60), transport: "https"))
    for branch in ["", "-upload-pack", "main..other", "main@{1}", "foo//bar", "foo/.git", "foo.lock", "foo.", "foo bar", "foo\\bar", "x\u{FEFF}", String(repeating: "🪶", count: 61)] {
        #expect(throws: (any Error).self) { try ContractValidation.codingRequest(decode(branch)) }
    }
    #expect(throws: (any Error).self) { try ContractValidation.codingRequest(decode("main", transport: "file")) }
}

@Test func repositoryCheckoutUsesOnlyItsOriginalFetchIdentity() throws {
    func decode(_ fetch: String, extra: [String: Any] = [:]) throws -> Components.Schemas.CodingToolRequest {
        var value: [String: Any] = ["kind": "checkout_repository", "fetchOperationId": fetch]
        for (key, entry) in extra { value[key] = entry }
        return try CrewJSON.decoder().decode(Components.Schemas.CodingToolRequest.self, from: JSONSerialization.data(withJSONObject: value))
    }
    let fetch = "ffffffff-ffff-ffff-ffff-ffffffffffff", request = try decode(fetch)
    try ContractValidation.codingRequest(request)
    guard case .case9(let checkout) = request else { Issue.record("Expected a repository checkout"); return }
    #expect(checkout.fetchOperationId == fetch)
    for invalid in ["", "../repository", "not-an-operation", "10000000-0000-9000-8000-000000000001"] {
        #expect(throws: (any Error).self) { try ContractValidation.codingRequest(decode(invalid)) }
    }
    for extra in [["path": "/tmp/repository"], ["repository": "other/repository"], ["command": "git clone"]] {
        #expect(throws: (any Error).self) { try decode(fetch, extra: extra) }
    }
}

@Test func candidateFreezeRetainsRawSelectedPathsAndRefusesCallerAuthority() throws {
    func decode(_ paths: [String], extra: [String: Any] = [:]) throws -> Components.Schemas.CodingToolRequest {
        var value: [String: Any] = ["kind": "freeze_candidate", "newPaths": paths]
        for (key, entry) in extra { value[key] = entry }
        return try CrewJSON.decoder().decode(Components.Schemas.CodingToolRequest.self, from: JSONSerialization.data(withJSONObject: value))
    }
    let paths = ["nested/e\u{301}-🪶.txt", String(repeating: "🪶", count: 1024)]
    let request = try decode(paths); try ContractValidation.codingRequest(request)
    guard case .case10(let freeze) = request else { Issue.record("Expected a candidate freeze"); return }
    #expect(freeze.newPaths.map { Data($0.utf8) } == paths.map { Data($0.utf8) })
    try ContractValidation.codingRequest(decode([]))
    for invalid in [["."], ["../escape"], ["/escape"], ["a\\b"], ["a//b"], ["nested/.GiT/config"], ["x", "x"], ["\u{0}"],
                    [String(repeating: "x/", count: 64) + "leaf"], [String(repeating: "🪶", count: 1025)], (0...32768).map { "file\($0)" }] {
        #expect(throws: (any Error).self) { try ContractValidation.codingRequest(decode(invalid)) }
    }
    let aliases = [".git . . ", "git~1", "GiT~1 .", ".git::$INDEX_ALLOCATION", "git~1:stream"] +
        [0x200c, 0x200d, 0x200e, 0x200f, 0x202a, 0x202b, 0x202c, 0x202d, 0x202e, 0x206a, 0x206b, 0x206c, 0x206d, 0x206e, 0x206f, 0xfeff]
        .compactMap { UnicodeScalar($0) }.map { ".g\($0)it" }
    for alias in aliases {
        #expect(throws: (any Error).self) { try ContractValidation.codingRequest(decode(["src/\(alias)/config"])) }
    }
    try ContractValidation.codingRequest(decode([".github/workflows/test.yml", ".gitignore", ".gitmodules", ".gitattributes", "git~10", ".git-extra", ".git space"]))
    for extra in [["tracked": ["injected.txt"]], ["root": "/tmp/source"], ["candidateId": "arbitrary"]] {
        #expect(throws: (any Error).self) { try decode(paths, extra: extra) }
    }
}

@Test func qualificationSelectsOneCandidateAndKeepsNotRunDistinct() throws {
    func decode(_ check: [String: Any], candidate: String = "ffffffff-ffff-ffff-ffff-ffffffffffff", extra: [String: Any] = [:]) throws -> Components.Schemas.CodingToolRequest {
        var value: [String: Any] = ["kind": "qualify_candidate", "candidateId": candidate, "check": check]
        for (key, entry) in extra { value[key] = entry }
        return try CrewJSON.decoder().decode(Components.Schemas.CodingToolRequest.self, from: JSONSerialization.data(withJSONObject: value))
    }
    let command = "  printf 'e\u{301} 🪶'\n", run: [String: Any] = ["kind": "run", "name": "Exact check", "command": command]
    let request = try decode(run); try ContractValidation.codingRequest(request)
    guard case .case11(let qualification) = request, case .case1(let check) = qualification.check else { Issue.record("Expected a candidate check"); return }
    #expect(Data(check.command.utf8) == Data(command.utf8))
    let notRun: [String: Any] = ["kind": "not_run", "name": "Unavailable", "reason": "The toolchain is unavailable."]
    try ContractValidation.codingRequest(decode(notRun))
    let invalidChecks: [[String: Any]] = [["cwd": "../escape"], ["cwd": "/source"], ["cwd": "nested/.GiT/config"], ["cwd": "git~1"], ["cwd": "a//b"],
                  ["timeoutMs": 0], ["timeoutMs": 600001], ["command": ""], ["command": "bad\u{0}"], ["name": String(repeating: "🪶", count: 51)]]
    for patch in invalidChecks {
        var invalid = run
        for (key, value) in patch { invalid[key] = value }
        #expect(throws: (any Error).self) { try ContractValidation.codingRequest(decode(invalid)) }
    }
    for invalid in ["", "../candidate", "not-a-uuid"] {
        #expect(throws: (any Error).self) { try ContractValidation.codingRequest(decode(run, candidate: invalid)) }
    }
    #expect(throws: (any Error).self) { try decode(run, extra: ["root": "/tmp/source"]) }
    #expect(throws: (any Error).self) { try decode(run.merging(["env": ["SECRET": "sentinel"]]) { _, new in new }) }
    #expect(throws: (any Error).self) { try ContractValidation.codingRequest(decode(["kind": "not_run", "name": "Unavailable", "reason": ""])) }
}

@Test func commitSelectsCandidateReportsAndPreservesMessage() throws {
    func decode(reports: [String], message: String = "  Exact e\u{301} 🪶 message\n", candidate: String = "ffffffff-ffff-ffff-ffff-ffffffffffff") throws -> Components.Schemas.CodingToolRequest {
        let value: [String: Any] = ["kind": "commit_candidate", "candidateId": candidate, "reportIds": reports, "message": message]
        return try CrewJSON.decoder().decode(Components.Schemas.CodingToolRequest.self, from: JSONSerialization.data(withJSONObject: value))
    }
    let report = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", request = try decode(reports: [report])
    try ContractValidation.codingRequest(request)
    guard case .case12(let commit) = request else { Issue.record("Expected a qualified commit request"); return }
    #expect(Data(commit.message.utf8) == Data("  Exact e\u{301} 🪶 message\n".utf8))
    for reports in [[], [report, report.uppercased()], Array(repeating: report, count: 33), ["not-a-report"]] {
        #expect(throws: (any Error).self) { try ContractValidation.codingRequest(decode(reports: reports)) }
    }
    for message in ["", "Nul\u{0}message", String(repeating: "🪶", count: 16385)] {
        #expect(throws: (any Error).self) { try ContractValidation.codingRequest(decode(reports: [report], message: message)) }
    }
    #expect(throws: (any Error).self) { try ContractValidation.codingRequest(decode(reports: [report], candidate: "not-a-candidate")) }
}


@Test func pushSelectsOnlyOneSavedCommit() throws {
    func decode(_ commit: String, extra: [String: Any] = [:]) throws -> Components.Schemas.CodingToolRequest {
        var value: [String: Any] = ["kind": "push_commit", "commitId": commit]
        for (key, entry) in extra { value[key] = entry }
        return try CrewJSON.decoder().decode(Components.Schemas.CodingToolRequest.self, from: JSONSerialization.data(withJSONObject: value))
    }
    let commit = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", request = try decode(commit)
    try ContractValidation.codingRequest(request)
    guard case .case13(let push) = request else { Issue.record("Expected a saved commit push"); return }
    #expect(push.commitId == commit)
    for invalid in ["", "../commit", "not-a-uuid"] {
        #expect(throws: (any Error).self) { try ContractValidation.codingRequest(decode(invalid)) }
    }
    for extra: [String: Any] in [["branch": "main"], ["force": true], ["repository": "other/repository"], ["token": "sentinel"]] {
        #expect(throws: (any Error).self) { try decode(commit, extra: extra) }
    }
}

@Test func publicationRequestsSelectOneSavedObservationAndPreserveBoundedLiteralText() throws {
    func decode(_ value: [String: Any]) throws -> Components.Schemas.CodingToolRequest {
        try CrewJSON.decoder().decode(Components.Schemas.CodingToolRequest.self, from: JSONSerialization.data(withJSONObject: value))
    }
    let observation = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", title = String(repeating: "🪶", count: 64)
    let body = String(repeating: "\u{0001}", count: 60000)
    let read = try decode(["kind": "read_publication_state"])
    try ContractValidation.codingRequest(read)
    guard case .case14 = read else { Issue.record("Expected publication read"); return }
    let draft = try decode(["kind": "create_draft_pr", "observationId": observation, "title": title, "body": body])
    try ContractValidation.codingRequest(draft)
    guard case .case15(let published) = draft else { Issue.record("Expected a draft request"); return }
    #expect(published.observationId == observation && published.title == title && published.body == body)
    let reply = try decode(["kind": "reply_to_pr", "observationId": observation, "body": body])
    try ContractValidation.codingRequest(reply)
    guard case .case16(let posted) = reply else { Issue.record("Expected a PR conversation reply"); return }
    #expect(posted.observationId == observation && posted.body == body)
    for invalid in ["", "../observation", "not-a-uuid"] {
        #expect(throws: (any Error).self) { try ContractValidation.codingRequest(decode(["kind": "reply_to_pr", "observationId": invalid, "body": "Reply"])) }
    }
    for invalid in ["", title + "🪶", "title\u{0000}"] {
        #expect(throws: (any Error).self) { try ContractValidation.codingRequest(decode(["kind": "create_draft_pr", "observationId": observation, "title": invalid, "body": "Body"])) }
    }
    for invalid in [body + "x", String(repeating: "🪶", count: 15001), "reply\u{0000}"] {
        #expect(throws: (any Error).self) { try ContractValidation.codingRequest(decode(["kind": "reply_to_pr", "observationId": observation, "body": invalid])) }
    }
    for extra: [String: Any] in [["repository": "other/repo"], ["head": "other"], ["ready": true], ["token": "sentinel"], ["commitId": observation]] {
        var value: [String: Any] = ["kind": "reply_to_pr", "observationId": observation, "body": "Reply"]
        for (key, entry) in extra { value[key] = entry }
        #expect(throws: (any Error).self) { try decode(value) }
        #expect(throws: (any Error).self) { try decode(["kind": "read_publication_state"].merging(extra) { _, rhs in rhs }) }
    }
}


@Test func publicationConsentRequiresTheDisplayedArtifactAndFreshWorkflowChoice() throws {
    let fixture = try NativeFixtures.load()
    for kind in ["push_commit", "create_draft_pr", "reply_to_pr"] {
        let snapshot = try #require(fixture.snapshots.first { $0.name == "recovery-publication-" + kind }).value
        guard case .RecoveryCard(let card) = snapshot.cards[0] else { Issue.record("Missing publication recovery"); return }
        let fields = RecoveryFields(card), offer = try #require(fields.linkedScope)
        #expect(offer.kind == .publication)
        let artifact = try #require(fixture.artifacts.compactMap { value -> Components.Schemas.JobArtifact.Case6Payload? in
            guard case .case6(let scope) = value, scope.artifactId == offer.artifactId else { return nil }; return scope
        }.first)
        try ContractValidation.artifact(.case6(artifact), jobID: snapshot.job.jobId, artifactID: artifact.artifactId)
        #expect(throws: CrewFailure.invalidInput) { try JobActions.recover(card, choice: .authorizeNewPublication, acknowledged: true) }
        #expect(throws: CrewFailure.invalidInput) { try JobActions.recoverPublication(card, artifact: artifact, acknowledged: false, approveWorkflows: kind == "push_commit") }
        #expect(throws: CrewFailure.invalidInput) { try JobActions.recoverPublication(card, artifact: artifact, acknowledged: true, approveWorkflows: kind != "push_commit") }
        let action = try JobActions.recoverPublication(card, artifact: artifact, acknowledged: true, approveWorkflows: kind == "push_commit")
        try JobActions.validate(action, snapshot: snapshot)
        #expect(try CanonicalCommandJSON.encode(action) == Data(fixture.command("authorize-new-" + kind).payloadCanonical.utf8))
        var changed = artifact; changed.scopeDigest = String(repeating: "f", count: 64)
        #expect(throws: CrewFailure.invalidInput) { try JobActions.recoverPublication(card, artifact: changed, acknowledged: true, approveWorkflows: kind == "push_commit") }
    }
}

@Test func publicationReviewChecksLiteralMarkersAndRequiredNullableBranchState() throws {
    let fixture = try NativeFixtures.load()
    let scopes = fixture.artifacts.compactMap { value -> Components.Schemas.JobArtifact.Case6Payload? in
        guard case .case6(let scope) = value else { return nil }; return scope
    }
    for scope in scopes {
        var review = scope.review
        switch review.publication {
        case .case1(var push):
            let data = try CrewJSON.encoder().encode(Components.Schemas.JobArtifact.case6(scope))
            var root = try #require(JSONSerialization.jsonObject(with: data) as? [String: Any])
            var rawReview = try #require(root["review"] as? [String: Any]), publication = try #require(rawReview["publication"] as? [String: Any])
            publication.removeValue(forKey: "expectedOld"); rawReview["publication"] = publication; root["review"] = rawReview
            let missing = try JSONSerialization.data(withJSONObject: root)
            #expect(throws: CrewFailure.invalidResponse) { try NativeWire.validateResponse(missing, operationID: "jobArtifact") }
            push.target = String(repeating: "d", count: 40); review.publication = .case1(push)
        case .case2(var draft): draft.postedBody += "changed"; review.publication = .case2(draft)
        case .case3(var reply): reply.postedBody += "changed"; review.publication = .case3(reply)
        }
        #expect(throws: CrewFailure.invalidResponse) { try ContractValidation.publicationReview(review, jobID: scope.jobId) }
    }
}
