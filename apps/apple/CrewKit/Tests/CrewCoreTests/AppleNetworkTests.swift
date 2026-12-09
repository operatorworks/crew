#if os(macOS)
import Foundation
import HTTPTypes
import Testing
@testable import CrewCore

private let fixtureDeviceID = "10000000-0000-4000-8000-000000000048"
private let fixtureJobID = "10000000-0000-4000-8000-000000000001"
private let fixtureBearer = "crewd.\(fixtureDeviceID)." + String(repeating: "A", count: 43)

private struct FixtureVault: CrewCredentialVault {
    func read(endpoint: CrewEndpoint) async -> StoredEnrollment? {
        .active(.init(bearer: fixtureBearer, deviceID: fixtureDeviceID))
    }
    func write(_ enrollment: StoredEnrollment, endpoint: CrewEndpoint) async throws { throw CrewFailure.conflict }
    func remove(endpoint: CrewEndpoint) async throws { throw CrewFailure.conflict }
}

private func waitFor(_ label: String, _ condition: () async throws -> Bool) async throws {
    let deadline = ContinuousClock.now + .seconds(10)
    repeat {
        if try await condition() { return }
        try await Task.sleep(for: .milliseconds(20))
    } while ContinuousClock.now < deadline
    Issue.record("Timed out waiting for \(label)")
    throw CrewFailure.unavailable
}

private final class LoopbackFixture {
    struct Record: Decodable {
        let kind: String
        let path: String?
        let method: String?
        let authorization: Bool?
        let cursor: String?
    }

    private let directory: URL
    private let process: Process
    let endpoint: CrewEndpoint
    let receiver: URL

    init(_ mode: String) async throws {
        let directory = FileManager.default.temporaryDirectory.appending(path: "crew-apple-network-\(UUID())")
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: false,
                                                 attributes: [.posixPermissions: 0o700])
        let process = Process()
        do {
            let script = try #require(Bundle.module.url(forResource: "loopback", withExtension: "py", subdirectory: "Fixtures"))
            process.executableURL = URL(fileURLWithPath: "/usr/bin/env")
            process.arguments = ["python3", script.path, directory.path, mode]
            try process.run()
            let portsFile = directory.appending(path: "ports.json")
            try await waitFor("owned server startup") { FileManager.default.fileExists(atPath: portsFile.path) || !process.isRunning }
            let ports = try JSONDecoder().decode([Int].self, from: Data(contentsOf: portsFile))
            let port = try #require(ports.first)
            let receiverPort = try #require(ports.last)
            endpoint = try CrewEndpoint("http://127.0.0.1:\(port)", allowLoopbackFixture: true)
            receiver = try #require(URL(string: "http://127.0.0.1:\(receiverPort)/check"))
        } catch {
            if process.isRunning { process.terminate(); process.waitUntilExit() }
            try? FileManager.default.removeItem(at: directory)
            throw error
        }
        self.directory = directory
        self.process = process
    }

    deinit {
        if process.isRunning { process.terminate(); process.waitUntilExit() }
        try? FileManager.default.removeItem(at: directory)
    }

    func events() throws -> [Record] {
        let file = directory.appending(path: "events.jsonl")
        guard FileManager.default.fileExists(atPath: file.path) else { return [] }
        let lines = try String(contentsOf: file, encoding: .utf8).split(separator: "\n", omittingEmptySubsequences: false)
        // A concurrent line becomes observable only after its newline is written.
        return try lines.dropLast().map { try JSONDecoder().decode(Record.self, from: Data($0.utf8)) }
    }

    func awaitEvent(_ kind: String) async throws {
        try await waitFor("loopback event \(kind)") {
            let records = try events()
            if records.contains(where: { $0.kind == "close_timeout" || $0.kind == "unexpected_bytes" }) {
                Issue.record("The client did not close its owned stream")
                throw CrewFailure.unavailable
            }
            return records.contains { $0.kind == kind }
        }
    }

    func finishNextObservation() throws {
        try Data().write(to: directory.appending(path: "finish"), options: .atomic)
    }
}

private actor StreamProgress {
    private(set) var received = false
    func markReceived() { received = true }
}

@Suite(.serialized)
struct AppleNetworkTests {
    @Test(.timeLimit(.minutes(1))) func liveRESTRefusesRedirectWithoutContactingSecondReceiver() async throws {
        let fixture = try await LoopbackFixture("redirect")
        let session = CredentialSession(endpoint: fixture.endpoint, vault: FixtureVault())
        let rest = NativeREST(session: session)
        await #expect(throws: CrewFailure.unavailable) { _ = try await rest.snapshot(jobID: fixtureJobID) }
        let (_, check) = try await URLSession.shared.data(from: fixture.receiver)
        #expect((check as? HTTPURLResponse)?.statusCode == 204)
        let records = try fixture.events()
        #expect(records.filter { $0.kind == "request" }.map(\.authorization) == [true])
        let receiverRequests = records.filter { $0.kind == "receiver" }
        #expect(receiverRequests.map(\.path) == ["/check"])
        #expect(receiverRequests.map(\.authorization) == [false])
    }

    @Test(.timeLimit(.minutes(1))) func liveRESTCancelsBeforeHeadersAndDuringBodyRead() async throws {
        let fixture = try await LoopbackFixture("rest")
        let rest = NativeREST(session: CredentialSession(endpoint: fixture.endpoint, vault: FixtureVault()))
        let pending = Task { try await rest.snapshot(jobID: fixtureJobID) }
        defer { pending.cancel() }
        try await fixture.awaitEvent("request")
        pending.cancel()
        await #expect(throws: CancellationError.self) { _ = try await pending.value }
        try await fixture.awaitEvent("rest_headers_closed")
        #expect(try fixture.events().filter { $0.kind == "request" }.map(\.authorization) == [true])

        let url = fixture.endpoint.url
        let progress = StreamProgress()
        let reading = Task {
            let request = HTTPRequest(method: .get, scheme: nil, authority: nil, path: "/body")
            let (response, stream) = try await LiveRESTTransport().send(request, body: nil, baseURL: url, operationID: "job")
            #expect(response.status.code == 200)
            var iterator = try #require(stream).makeAsyncIterator()
            let firstChunk = try await iterator.next()
            #expect(firstChunk?.isEmpty == false)
            await progress.markReceived()
            while try await iterator.next() != nil {}
        }
        defer { reading.cancel() }
        try await waitFor("production REST body bytes") { await progress.received }
        reading.cancel()
        await #expect(throws: CancellationError.self) { try await reading.value }
        try await fixture.awaitEvent("rest_body_closed")
        #expect(try fixture.events().filter { $0.kind == "request" }.map(\.path) ==
                ["/v1/jobs/\(fixtureJobID)", "/body"])
    }

    @Test(.timeLimit(.minutes(1))) func liveObservationClosesSocketsAndReplaysFromAnExpiredCursor() async throws {
        let fixture = try await LoopbackFixture("observation")
        let session = CredentialSession(endpoint: fixture.endpoint, vault: FixtureVault())
        let progress = StreamProgress()
        let watching = Task {
            try await JobObservationConnection.watch(session: session, deviceID: fixtureDeviceID, jobID: fixtureJobID, after: nil) { _, cursor in
                #expect(cursor == "40")
                await progress.markReceived()
            }
        }
        defer { watching.cancel() }
        try await waitFor("first AG-UI snapshot") { await progress.received }
        watching.cancel()
        await #expect(throws: CancellationError.self) { try await watching.value }
        try await fixture.awaitEvent("observer_closed")

        await #expect(throws: CrewFailure.cursorExpired) {
            try await JobObservationConnection.watch(session: session, deviceID: fixtureDeviceID, jobID: fixtureJobID, after: 40) { _, _ in
                Issue.record("An expired cursor delivered a frame")
            }
        }
        try fixture.finishNextObservation()
        let resumed = StreamProgress()
        try await JobObservationConnection.watch(session: session, deviceID: fixtureDeviceID, jobID: fixtureJobID, after: nil) { _, cursor in
            if cursor == "40" { await resumed.markReceived() }
        }
        #expect(await resumed.received)
        try await fixture.awaitEvent("terminal_closed")
        let requests = try fixture.events().filter { $0.kind == "request" }
        #expect(requests.map(\.method) == ["POST", "POST", "POST"])
        #expect(requests.map(\.path) == Array(repeating: "/v1/jobs/\(fixtureJobID)/events", count: 3))
        #expect(requests.map(\.cursor) == [nil, "40", nil])
        #expect(requests.map(\.authorization) == [true, true, true])
    }
}
#endif
