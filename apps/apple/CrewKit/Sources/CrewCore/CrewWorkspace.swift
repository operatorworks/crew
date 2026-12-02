import CrewAPI
import Foundation
import Observation
import OpenAPIRuntime

@MainActor @Observable public final class CrewWorkspace {
    public enum Phase: Equatable { case setup, pairing, connected }
    public enum CreationSubmission: Equatable { case invalid, saved(commandID: String), confirmed(resourceID: String) }
    public private(set) var phase = Phase.setup
    public private(set) var server = ""
    public private(set) var pendingDeviceName: String?
    public private(set) var devices: [Components.Schemas.Device] = []
    public private(set) var models: [Components.Schemas.QualifiedModel] = []
    public private(set) var members: [Components.Schemas.Member] = []
    public private(set) var jobs: [Components.Schemas.Job] = []
    public private(set) var requests: [JournalEntry] = []
    public private(set) var error: String?
    public private(set) var featureNotice: String?
    public private(set) var busy = false
    public private(set) var invitation: String?
    private let vault: any CrewCredentialVault
    private let directory: URL
    private let transport: any ClientTransport
    private let observer: any JobObserver
    private let hash: CommandJournal.Digest
    private let secret: @Sendable () throws -> String
    private var session: CredentialSession?
    private var rest: NativeREST?
    private var journal: CommandJournal?
    private var commands: NativeCommands?
    private var screens: [String: JobScreenModel] = [:]
    private var generation = 0

    public init(vault: any CrewCredentialVault, directory: URL,
                transport: any ClientTransport = LiveRESTTransport(), observer: any JobObserver = LiveJobObserver(),
                hash: @escaping CommandJournal.Digest = CommandDigest.sha256,
                secret: @escaping @Sendable () throws -> String = EnrollmentSecret.generate) {
        self.vault = vault; self.directory = directory; self.transport = transport; self.observer = observer; self.hash = hash; self.secret = secret
    }
    public func connect(_ address: String) async {
        guard !busy else { return }
        if let endpoint = try? CrewEndpoint(address), endpoint.identity == server, phase == .connected {
            let expected = generation
            busy = true; defer { if generation == expected { busy = false } }
            await refresh(); return
        }
        generation += 1
        let expected = generation
        busy = true; defer { if generation == expected { busy = false } }
        await flushDrafts(); clearConnection(); session = nil; rest = nil; phase = .setup
        do {
            let endpoint = try CrewEndpoint(address)
            let credentials = CredentialSession(endpoint: endpoint, vault: vault, digest: hash, secret: secret)
            let client = NativeREST(session: credentials, transport: transport)
            let stored = try await credentials.enrollment()
            guard generation == expected else { return }
            session = credentials; rest = client; server = endpoint.identity; error = nil
            switch stored {
            case .active:
                try await activate(credentials: credentials, rest: client, expected: expected)
            case .pending(let pending): pendingDeviceName = pending.request.name; phase = .pairing
            case nil: pendingDeviceName = nil; phase = .pairing
            }
        } catch { if generation == expected { report(error, expected: expected) } }
    }
    public func pair(invitation: String, name: String, platform: Components.Schemas.PairDevice.PlatformPayload) async {
        guard !busy, let session, let rest else { return }
        generation += 1
        let expected = generation
        busy = true; defer { if generation == expected { busy = false } }
        do {
            _ = try await session.preparePairing(invitation: invitation, name: name, platform: platform)
            guard generation == expected else { return }
            pendingDeviceName = name
            _ = try await rest.redeemPreparedPairing()
            try await activate(credentials: session, rest: rest, expected: expected)
        } catch { if generation == expected { report(error, expected: expected) } }
    }
    public func retryPairing() async {
        guard !busy, let session, let rest else { return }
        generation += 1
        let expected = generation
        busy = true; defer { if generation == expected { busy = false } }
        do { _ = try await rest.redeemPreparedPairing(); try await activate(credentials: session, rest: rest, expected: expected) }
        catch { if generation == expected { report(error, expected: expected) } }
    }
    private func activate(credentials: CredentialSession, rest: NativeREST, expected: Int) async throws {
        let deviceID = try await credentials.deviceID()
        guard generation == expected, session === credentials else { throw CancellationError() }
        let folder = directory.appending(path: try hash(Data(credentials.endpoint.identity.utf8)) + "-" + deviceID)
        let journal = try CommandJournal(directory: folder, endpoint: credentials.endpoint, deviceID: deviceID, digest: hash)
        let client = NativeREST(session: credentials, transport: transport, deviceID: deviceID)
        self.rest = client; self.journal = journal; self.commands = NativeCommands(journal: journal, rest: client)
        phase = .connected; pendingDeviceName = nil
        await refresh()
    }
    public func refresh() async {
        guard let rest else { return }
        let expected = generation
        error = nil; featureNotice = nil
        do {
            let fetchedDevices = try await rest.devices(), fetchedModels = try await rest.models()
            guard generation == expected else { return }
            devices = fetchedDevices; models = fetchedModels
        } catch { guard generation == expected else { return }; report(error, expected: expected) }
        do {
            let fetchedMembers = try await rest.members().members, fetchedJobs = try await rest.jobs().jobs
            guard generation == expected else { return }
            members = fetchedMembers; jobs = fetchedJobs
        } catch { guard generation == expected else { return }; featureNotice = JobPresentation.failure(error) }
        await reconcile()
        guard generation == expected else { return }
        let stored = try? await session?.enrollment()
        guard generation == expected else { return }
        if stored == nil { clearConnection(); phase = .pairing }
    }
    public func createAgent(name: String, instructions: String, profile: String) async -> CreationSubmission {
        guard !busy, let journal, let commands, let model = models.first(where: { $0.profileId == profile && $0.readiness == .ready }) else { return .invalid }
        let expected = generation
        busy = true; defer { if generation == expected { busy = false } }
        var savedID: String?
        do {
            let entry = try await journal.prepareAgent(requestID: UUID().uuidString.lowercased(), displayName: name, instructions: instructions.isEmpty ? nil : instructions, model: model)
            savedID = entry.commandID
            guard case .agent(let member) = try await commands.sendExplicitly(commandID: entry.commandID) else { throw CrewFailure.invalidResponse }
            guard generation == expected else { return .invalid }
            await refresh()
            return .confirmed(resourceID: member.memberId)
        } catch { if generation == expected { report(error, expected: expected) } }
        await loadRequests()
        return savedID.map { .saved(commandID: $0) } ?? .invalid
    }
    public func createJob(memberID: String, text: String) async -> CreationSubmission {
        guard !busy, let journal, let commands,
              let member = members.first(where: { $0.memberId == memberID && $0.engine == .pi }),
              models.contains(where: { $0.profileId == member.profile && $0.readiness == .ready }) else { return .invalid }
        let expected = generation
        busy = true; defer { if generation == expected { busy = false } }
        var savedID: String?
        do {
            let jobID = UUID().uuidString.lowercased()
            let body = Components.Schemas.CreateJob(jobId: jobID, commandId: UUID().uuidString.lowercased(), title: "Coding job", text: text)
            let entry = try await journal.prepare(body, memberID: memberID)
            savedID = entry.commandID
            _ = try await commands.sendExplicitly(commandID: entry.commandID)
            guard generation == expected else { return .invalid }
            await refresh()
            return .confirmed(resourceID: jobID)
        } catch { if generation == expected { report(error, expected: expected) } }
        await loadRequests()
        return savedID.map { .saved(commandID: $0) } ?? .invalid
    }
    public func screen(jobID: String) throws -> JobScreenModel {
        if let screen = screens[jobID] { return screen }
        guard screens.count < 20, let rest, let journal, let commands else { throw CrewFailure.capacity }
        let expected = generation
        let screen = try JobScreenModel(jobID: jobID, rest: rest, journal: journal, commands: commands, observer: observer) { [weak self] in
            self?.authenticationLost(expected: expected)
        }
        screens[jobID] = screen
        return screen
    }
    public func reconcile() async {
        let expected = generation
        do { try await commands?.reconcile() } catch { if generation == expected { report(error, expected: expected) } }
        guard generation == expected else { return }
        await loadRequests()
    }
    public func retrySaved(_ id: String) async {
        guard !busy, let commands else { return }
        let expected = generation
        busy = true; defer { if generation == expected { busy = false } }
        do { _ = try await commands.sendExplicitly(commandID: id); if generation == expected { await refresh() } }
        catch { if generation == expected { report(error, expected: expected) } }
        await loadRequests()
    }
    public func clearCompleted() async {
        let expected = generation
        do { try await journal?.forgetSettled() } catch { if generation == expected { report(error, expected: expected) } }
        await loadRequests()
    }
    public func createInvitation() async {
        guard !busy, let rest else { return }
        let expected = generation
        busy = true; defer { if generation == expected { busy = false } }
        do { let value = try await rest.createInvitation().invitation; if generation == expected { invitation = value } }
        catch { if generation == expected { report(error, expected: expected) } }
    }
    public func hideInvitation() { invitation = nil }
    public func revoke(_ id: String) async {
        guard !busy, let rest else { return }
        let expected = generation
        busy = true; defer { if generation == expected { busy = false } }
        do { _ = try await rest.revokeDevice(id); if generation == expected { await refresh() } }
        catch { if generation == expected { report(error, expected: expected) } }
    }
    public func signOut() async {
        generation += 1
        let expected = generation
        busy = true; defer { if generation == expected { busy = false } }
        phase = .setup
        await flushDrafts(); suspend(); await session?.invalidate()
        clearConnection(); session = nil; rest = nil; server = ""
    }
    public func flushDrafts() async { for screen in screens.values { await screen.flushDraft() } }
    public func suspend() { for screen in screens.values { screen.suspend() } }
    public func resume() { for screen in screens.values { screen.resume() } }
    private func report(_ error: any Error, expected: Int) {
        guard generation == expected else { return }
        self.error = JobPresentation.failure(error)
        if error as? CrewFailure == .unauthenticated { authenticationLost(expected: expected) }
    }
    private func authenticationLost(expected: Int) {
        guard generation == expected, phase == .connected else { return }
        generation += 1; busy = false
        clearConnection(); phase = .pairing
    }
    private func loadRequests() async {
        let expected = generation
        let values = await journal?.allEntries() ?? []
        if generation == expected { requests = values }
    }
    private func clearConnection() {
        suspend(); screens = [:]; commands = nil; journal = nil; devices = []; models = []; members = []; jobs = []; requests = []; invitation = nil
    }
}
