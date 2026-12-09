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
        let scenario: String
        let kind: String
        let path: String?
        let method: String?
        let authorization: Bool?
        let cursor: String?
    }

    private let directory: URL
    private let process: Process
    private let ports: [String: Int]
    let receiver: URL

    init() async throws {
        let directory = FileManager.default.temporaryDirectory.appending(path: "crew-apple-network-\(UUID())")
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: false,
                                                 attributes: [.posixPermissions: 0o700])
        let process = Process()
        do {
            let script = try #require(Bundle.module.url(forResource: "loopback", withExtension: "py", subdirectory: "Fixtures"))
            process.executableURL = URL(fileURLWithPath: "/usr/bin/env")
            process.arguments = ["python3", script.path, directory.path]
            try process.run()
            let portsFile = directory.appending(path: "ports.json")
            try await waitFor("owned server startup") { FileManager.default.fileExists(atPath: portsFile.path) || !process.isRunning }
            ports = try JSONDecoder().decode([String: Int].self, from: Data(contentsOf: portsFile))
            let receiverPort = try #require(ports["receiver"])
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

    func endpoint(_ scenario: String) throws -> CrewEndpoint {
        let port = try #require(ports[scenario])
        return try CrewEndpoint("http://127.0.0.1:\(port)", allowLoopbackFixture: true)
    }

    func events(_ scenario: String) throws -> [Record] {
        let file = directory.appending(path: "events.jsonl")
        guard FileManager.default.fileExists(atPath: file.path) else { return [] }
        let lines = try String(contentsOf: file, encoding: .utf8).split(separator: "\n", omittingEmptySubsequences: false)
        // A concurrent line becomes observable only after its newline is written.
        return try lines.dropLast().map { try JSONDecoder().decode(Record.self, from: Data($0.utf8)) }
            .filter { $0.scenario == scenario }
    }

    func awaitEvent(_ kind: String, scenario: String) async throws {
        try await waitFor("loopback event \(kind)") {
            let records = try events(scenario)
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

@Test(.timeLimit(.minutes(1))) func liveAppleTransportsCloseSocketsAndKeepCredentialsLocal() async throws {
    let fixture = try await LoopbackFixture()
    try await verifyRedirect(fixture)
    try await verifyRESTCancellation(fixture)
    try await verifyObservation(fixture)
}

private func verifyRedirect(_ fixture: LoopbackFixture) async throws {
    let session = CredentialSession(endpoint: try fixture.endpoint("redirect"), vault: FixtureVault())
    let rest = NativeREST(session: session)
    await #expect(throws: CrewFailure.unavailable) { _ = try await rest.snapshot(jobID: fixtureJobID) }
    let (_, check) = try await URLSession.shared.data(from: fixture.receiver)
    #expect((check as? HTTPURLResponse)?.statusCode == 204)
    let records = try fixture.events("redirect")
    #expect(records.filter { $0.kind == "request" }.map(\.authorization) == [true])
    let receiverRequests = try fixture.events("receiver")
    #expect(receiverRequests.map(\.path) == ["/check"])
    #expect(receiverRequests.map(\.authorization) == [false])
}

private func verifyRESTCancellation(_ fixture: LoopbackFixture) async throws {
    let endpoint = try fixture.endpoint("rest")
    let rest = NativeREST(session: CredentialSession(endpoint: endpoint, vault: FixtureVault()))
    let pending = Task { try await rest.snapshot(jobID: fixtureJobID) }
    defer { pending.cancel() }
    try await fixture.awaitEvent("request", scenario: "rest")
    pending.cancel()
    await #expect(throws: CancellationError.self) { _ = try await pending.value }
    try await fixture.awaitEvent("rest_headers_closed", scenario: "rest")
    #expect(try fixture.events("rest").filter { $0.kind == "request" }.map(\.authorization) == [true])

    let url = endpoint.url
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
    try await fixture.awaitEvent("rest_body_closed", scenario: "rest")
    #expect(try fixture.events("rest").filter { $0.kind == "request" }.map(\.path) ==
            ["/v1/jobs/\(fixtureJobID)", "/body"])
}

private func verifyObservation(_ fixture: LoopbackFixture) async throws {
    let session = CredentialSession(endpoint: try fixture.endpoint("observation"), vault: FixtureVault())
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
    try await fixture.awaitEvent("observer_closed", scenario: "observation")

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
    try await fixture.awaitEvent("terminal_closed", scenario: "observation")
    let requests = try fixture.events("observation").filter { $0.kind == "request" }
    #expect(requests.map(\.method) == ["POST", "POST", "POST"])
    #expect(requests.map(\.path) == Array(repeating: "/v1/jobs/\(fixtureJobID)/events", count: 3))
    #expect(requests.map(\.cursor) == [nil, "40", nil])
    #expect(requests.map(\.authorization) == [true, true, true])
}
#endif
