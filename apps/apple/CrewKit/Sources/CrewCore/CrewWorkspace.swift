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
    public private(set) var imageModels: [Components.Schemas.ListImageModelsResponse.ModelsPayloadPayload] = []
    public private(set) var registeredProfiles: Components.Schemas.ListHostedProfilesResponse.RegisteredProfilesPayload = []
    public private(set) var models: [Components.Schemas.QualifiedModel] = []
    public private(set) var members: [Components.Schemas.Member] = []
    public private(set) var jobs: [Components.Schemas.Job] = []
    public private(set) var requests: [JournalEntry] = []
    public private(set) var error: String?
    public private(set) var featureNotice: String?
    public private(set) var busy = false
    public private(set) var invitation: String?
    public private(set) var notificationInbox: Components.Schemas.NotificationInbox?
    public private(set) var notificationNotice: String?
    public private(set) var pushDelivery = PushDelivery.notEnabled
    public struct NotificationNavigation: Equatable, Sendable {
        public let id: UUID
        public let jobID: String
    }
    public enum PushDelivery: Sendable {
        case notEnabled, denied, registering, available, disabled, unavailable
        public var description: String {
            switch self {
            case .notEnabled: "Push notifications are not enabled. All job updates remain available here."
            case .denied: "Notifications are denied in system settings. All job updates remain available here."
            case .registering: "Setting up notifications. All job updates remain available here."
            case .available: "Push notifications are enabled on this device."
            case .disabled: "Push notifications are off in Crew. All job updates remain available here."
            case .unavailable: "Push delivery is currently unavailable. All job updates remain available here."
            }
        }
    }
    public private(set) var notificationNavigation: NotificationNavigation?
    @ObservationIgnored public var authorizeNotifications: (@MainActor () async -> Void)?
    @ObservationIgnored public var optOutOfNotifications: (@MainActor () async -> Void)?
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
    public private(set) var providerAccounts: Components.Schemas.ProviderSettingsResponse?
    public private(set) var providerNotice: String?
    private var providerOperationKey: String?
    private var generation = 0
    private var notificationReadRequest = 0
    private var notificationOpenRequest = 0

    public init(vault: any CrewCredentialVault, directory: URL,
                transport: any ClientTransport = LiveRESTTransport(), observer: any JobObserver = LiveJobObserver(),
                hash: @escaping CommandJournal.Digest = CommandDigest.sha256,
                secret: @escaping @Sendable () throws -> String = EnrollmentSecret.generate) {
        self.vault = vault; self.directory = directory; self.transport = transport; self.observer = observer; self.hash = hash; self.secret = secret
    }
    private func hostedDraftURL(member: String, conversation: String, request: String) async throws -> URL {
        guard let session else { throw CrewFailure.unauthenticated }
        let expected = generation
        let binding = try await session.authorization()
        guard expected == generation else { throw CrewFailure.conflict }
        let scope = try hash(Data([server, binding.bearer, member, conversation, request].joined(separator: "|").utf8))
        return directory.appendingPathComponent("turn-" + scope + ".json")
    }
    public func pendingHostedMessage(member: String, conversation: String, request: String) async throws -> String? {
        let file = try await hostedDraftURL(member: member, conversation: conversation, request: request)
        guard FileManager.default.fileExists(atPath: file.path) else { return nil }
        return try JSONDecoder().decode(String.self, from: Data(contentsOf: file))
    }
    public func discardHostedMessage(member: String, conversation: String, request: String) async throws {
        let file = try await hostedDraftURL(member: member, conversation: conversation, request: request)
        if FileManager.default.fileExists(atPath: file.path) { try FileManager.default.removeItem(at: file) }
    }
    public func hostedTurn(member: String, conversation: String, request: String, text: String?) async throws -> Components.Schemas.SendHostedTurnResponse {
        guard phase == .connected, let rest else { throw CrewFailure.unauthenticated }
        let expected = generation
        let file = try await hostedDraftURL(member: member, conversation: conversation, request: request)
        guard expected == generation else { throw CrewFailure.conflict }
        if let text {
            if FileManager.default.fileExists(atPath: file.path) {
                let previous = try JSONDecoder().decode(String.self, from: Data(contentsOf: file))
                guard previous.utf8.elementsEqual(text.utf8) else { throw CrewFailure.conflict }
            } else {
                try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
                let data = try JSONEncoder().encode(text)
                #if os(iOS)
                try data.write(to: file, options: [.atomic, .completeFileProtection])
                #else
                try data.write(to: file, options: [.atomic])
                #endif
            }
        }
        let receipt: Components.Schemas.SendHostedTurnResponse
        do {
            receipt = try await rest.hostedTurn(member: member, conversation: conversation, request: request, text: text)
        } catch CrewFailure.invalidInput {
            try? FileManager.default.removeItem(at: file)
            throw CrewFailure.invalidInput
        }
        try? FileManager.default.removeItem(at: file)
        guard expected == generation else { throw CrewFailure.conflict }
        return receipt
    }
    public func imageConnection() throws -> NativeREST {
        guard phase == .connected, let rest else { throw CrewFailure.unauthenticated }
        return rest
    }
    public struct ImageDraft: Codable, Sendable {
        public var pending: Bool?
        public var request: Components.Schemas.GenerateImageBody
        public var images: [Data]
        var keys: [String]
        var uploaded: [String]
        let created: Date
    }
    private func imageDraftURL(member: String, binding: DeviceAuthorization) throws -> URL {
        let scope = try hash(Data((server + "|" + member + "|" + binding.bearer).utf8))
        return directory.appendingPathComponent("image-" + scope + ".json")
    }
    public func savedImageDraft(member: String) async throws -> ImageDraft? {
        guard let session else { throw CrewFailure.unauthenticated }
        let expected = generation
        let binding = try await session.authorization()
        guard generation == expected else { throw CancellationError() }
        let url = try imageDraftURL(member: member, binding: binding)
        guard FileManager.default.fileExists(atPath: url.path) else { return nil }
        return try JSONDecoder().decode(ImageDraft.self, from: Data(contentsOf: url))
    }
    private var imageSending: Set<String> = []
    public func submitImage(member: String, _ request: Components.Schemas.GenerateImageBody?, images: [Data] = []) async throws {
        guard let session, imageSending.insert(member).inserted else { throw CrewFailure.conflict }
        defer { imageSending.remove(member) }
        let rest = try imageConnection(), expected = generation
        let binding = try await session.authorization()
        let file = try imageDraftURL(member: member, binding: binding)
        func save(_ draft: ImageDraft) throws {
            guard expected == generation else { throw CrewFailure.conflict }
            try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
            let bytes = try JSONEncoder().encode(draft)
            #if os(iOS)
            try bytes.write(to: file, options: [.atomic, .completeFileProtection])
            #else
            try bytes.write(to: file, options: [.atomic])
            #endif
        }
        var draft: ImageDraft
        if let previous = try await savedImageDraft(member: member), previous.pending != false {
            draft = previous
            guard draft.created.addingTimeInterval(3600) > Date() else {
                draft.pending = false; try save(draft)
                throw CrewFailure.cursorExpired
            }
            guard request == nil || draft.request.id == request?.id else { throw CrewFailure.conflict }
        } else {
            guard let request else { return }
            guard images.count <= 10, images.allSatisfy({ !$0.isEmpty && $0.count <= 8*1024*1024 }),
                  images.reduce(0, { $0 + $1.count }) <= 32*1024*1024 else { throw CrewFailure.capacity }
            draft = ImageDraft(request: request, images: images, keys: images.map { _ in UUID().uuidString.lowercased() }, uploaded: [], created: Date())
            try save(draft)
        }
        while draft.uploaded.count < draft.images.count {
            let index = draft.uploaded.count
            try await session.validateBinding(binding)
            do {
                let upload = try await rest.uploadImage(draft.images[index], key: draft.keys[index])
                draft.uploaded.append(upload.id)
            } catch let failure as CrewFailure where [.invalidInput, .notFound, .cursorExpired].contains(failure) {
                draft.pending = false
                try save(draft)
                throw failure
            }
            try save(draft)
        }
        draft.request.inputIds = draft.uploaded
        try save(draft)
        try await session.validateBinding(binding)
        do {
            _ = try await rest.generateImage(member: member, draft.request)
        } catch let failure as CrewFailure where [.capacity, .invalidInput, .notFound, .cursorExpired].contains(failure) {
            draft.pending = false; try save(draft)
            throw failure
        }
        guard expected == generation else { throw CrewFailure.conflict }
        try FileManager.default.removeItem(at: file)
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
        await flushDrafts()
        try? await rest?.unregisterPush()
        guard generation == expected else { return }
        clearConnection(); session = nil; rest = nil; phase = .setup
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
        providerOperationKey = "crew.provider.operation." + folder.lastPathComponent
        self.rest = client; self.journal = journal; self.commands = NativeCommands(journal: journal, rest: client)
        phase = .connected; pendingDeviceName = nil
        await refresh()
    }
    public func refreshProviderAccounts() async {
        guard let rest, let key = providerOperationKey else { return }
        let expected = generation
        do {
            if let pending = UserDefaults.standard.string(forKey: key) {
                do {
                    let receipt = try await rest.providerOperation(pending)
                    guard expected == generation else { return }
                    providerNotice = receipt.status.rawValue == "revision_conflict" ? "Another edit changed this account. Review its settings before submitting again." : "Provider operation: " + receipt.status.rawValue
                } catch CrewFailure.notFound {
                    guard expected == generation else { return }
                    providerNotice = "The server has no receipt for this operation. Review the current revision before submitting again."
                }
                if UserDefaults.standard.string(forKey: key) == pending { UserDefaults.standard.removeObject(forKey: key) }
            }
            let settings = try await rest.providerSettings()
            guard expected == generation else { return }
            providerAccounts = settings
        } catch { report(error, expected: expected) }
    }
    public enum ProviderAction {
        case save(templates: [String], secrets: [String: String])
        case test(template: String, policyDigest: String)
        case disconnect
    }

    public func changeProvider(_ name: String, revision: Int, action: ProviderAction) async {
        guard !busy, let rest, let key = providerOperationKey else { return }
        let expected = generation, id = UUID().uuidString.lowercased()
        busy = true
        defer { if generation == expected { busy = false } }
        providerNotice = nil
        UserDefaults.standard.set(id, forKey: key)
        do {
            switch action {
            case .save(let templates, let secrets):
                _ = try await rest.saveProvider(name, body: .init(expectedRevision: revision, operationId: id,
                    templateIds: templates, secrets: .init(additionalProperties: secrets)))
            case .test(let template, let policyDigest):
                _ = try await rest.testProvider(name, template: template, policyDigest: policyDigest, revision: revision, operation: id)
            case .disconnect:
                _ = try await rest.removeProvider(name, revision: revision, operation: id)
            }
            if UserDefaults.standard.string(forKey: key) == id { UserDefaults.standard.removeObject(forKey: key) }
        } catch {
            guard generation == expected else { return }
            providerNotice = JobPresentation.failure(error)
            if let failure = error as? CrewFailure, failure != .unknownOutcome && failure != .conflict,
               UserDefaults.standard.string(forKey: key) == id { UserDefaults.standard.removeObject(forKey: key) }
            report(error, expected: expected)
        }
        guard generation == expected else { return }
        await refreshProviderAccounts()
        if generation == expected { await refresh() }
    }
    public func refresh() async {
        guard let rest else { return }
        let expected = generation
        error = nil; featureNotice = nil
        do {
            let fetched = try await rest.devices()
            guard generation == expected else { return }
            devices = fetched
        } catch { guard generation == expected else { return }; devices = []; report(error, expected: expected) }
        do {
            let fetched = try await rest.models()
            guard generation == expected else { return }
            models = fetched
        } catch { guard generation == expected else { return }; models = []; report(error, expected: expected) }
        do {
            let fetched = try await rest.hostedProfiles()
            guard generation == expected else { return }
            registeredProfiles = fetched.filter { entry in
                !models.contains { $0.engine.rawValue == entry.engine.rawValue && $0.profileId == entry.profile }
            }
        } catch { guard generation == expected else { return }; registeredProfiles = []; report(error, expected: expected) }
        do {
            let choices = try await rest.imageModels()
            guard generation == expected else { return }
            imageModels = choices
        } catch { guard generation == expected else { return }; imageModels = [] }
        do {
            let fetchedMembers = try await rest.members().members, fetchedJobs = try await rest.jobs().jobs
            guard generation == expected else { return }
            members = fetchedMembers; jobs = fetchedJobs
        } catch { guard generation == expected else { return }; featureNotice = JobPresentation.failure(error) }
        await reconcile()
        guard generation == expected else { return }
        let stored = try? await session?.enrollment()
        guard generation == expected else { return }
        if stored == nil { clearPrivateImageDrafts(); clearConnection(); phase = .pairing }
    }
    public func createAgent(name: String, instructions: String, profile: String, registeredEngine: String? = nil) async -> CreationSubmission {
        guard !busy, let journal, let commands else { return .invalid }
        let expected = generation
        busy = true; defer { if generation == expected { busy = false } }
        var savedID: String?
        do {
            let entry: JournalEntry
            let id = UUID().uuidString.lowercased()
            if let registeredEngine {
                guard registeredProfiles.contains(where: { $0.engine.rawValue == registeredEngine && $0.profile == profile }),
                      let engine = Components.Schemas.CreateMember.EnginePayload(rawValue: registeredEngine) else { return .invalid }
                entry = try await journal.prepareMember(requestID: id, displayName: name, profile: profile, engine: engine, instructions: instructions.isEmpty ? nil : instructions)
            } else if imageModels.contains(where: { $0.profile == profile && $0.state == .ready }) {
                entry = try await journal.prepareImageMember(requestID: id, displayName: name, profile: profile)
            } else if let model = models.first(where: { $0.profileId == profile && $0.readiness == .ready }) {
                entry = try await journal.prepareAgent(requestID: id, displayName: name, instructions: instructions.isEmpty ? nil : instructions, model: model)
            } else { return .invalid }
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
    public func refreshNotifications(before: Int? = nil) async {
        guard phase == .connected, let rest else { return }
        let expected = generation
        notificationReadRequest += 1
        let request = notificationReadRequest
        do {
            let value = try await rest.notifications(before: before)
            guard generation == expected, notificationReadRequest == request else { return }
            // Pages replace the bounded inbox window; unreadCount remains global.
            notificationInbox = value; notificationNotice = nil
        } catch {
            guard generation == expected else { return }
            if (error as? CrewFailure) == .unauthenticated { authenticationLost(expected: expected) }
            else if notificationReadRequest == request { notificationNotice = JobPresentation.failure(error) }
        }
    }
    public func markNotificationRead(_ value: Components.Schemas.JobNotification) async {
        guard phase == .connected, let rest else { return }
        let expected = generation
        notificationReadRequest += 1
        do {
            _ = try await rest.markNotificationsRead(jobID: value.jobId, through: value.eventSequence)
            guard generation == expected else { return }
            await refreshNotifications()
        } catch {
            guard generation == expected else { return }
            notificationNotice = JobPresentation.failure(error)
            if (error as? CrewFailure) == .unauthenticated { authenticationLost(expected: expected) }
        }
    }
    public func openNotification(_ hint: NotificationHint) async {
        guard phase == .connected, let rest else { return }
        let expected = generation
        notificationOpenRequest += 1
        let request = notificationOpenRequest
        do {
            let snapshot = try await rest.openNotification(hint)
            guard generation == expected, notificationOpenRequest == request else { return }
            navigateToNotification(snapshot.job)
        } catch {
            guard generation == expected else { return }
            notificationNotice = JobPresentation.failure(error)
            if (error as? CrewFailure) == .unauthenticated { authenticationLost(expected: expected) }
        }
    }
    public func openNotification(_ value: Components.Schemas.JobNotification) async {
        guard phase == .connected, let rest else { return }
        let expected = generation
        notificationOpenRequest += 1
        let request = notificationOpenRequest
        do {
            let snapshot = try await rest.snapshot(jobID: value.jobId)
            guard generation == expected, notificationOpenRequest == request else { return }
            navigateToNotification(snapshot.job)
        } catch {
            guard generation == expected else { return }
            notificationNotice = JobPresentation.failure(error)
            if (error as? CrewFailure) == .unauthenticated { authenticationLost(expected: expected) }
        }
    }
    private func navigateToNotification(_ job: Components.Schemas.Job) {
        if let index = jobs.firstIndex(where: { $0.jobId == job.jobId }) { jobs[index] = job }
        else { jobs.insert(job, at: 0); jobs = Array(jobs.prefix(100)) }
        notificationNotice = nil
        notificationNavigation = .init(id: UUID(), jobID: job.jobId)
    }
    public func setPushDelivery(_ state: PushDelivery) { pushDelivery = state }
    public func enableNotifications() async {
        if let authorizeNotifications { await authorizeNotifications() }
        else { pushDelivery = .unavailable }
    }
    public func disableNotifications() async {
        if let optOutOfNotifications { await optOutOfNotifications() }
        else { await unregisterPush() }
    }
    public func registerPush(token: Data, topic: String, environment: String) async {
        guard phase == .connected, let rest else { return }
        let expected = generation
        do {
            try await rest.registerPush(token: token, topic: topic, environment: environment)
            guard generation == expected else { return }
            pushDelivery = .available
        } catch {
            guard generation == expected else { return }
            pushDelivery = .unavailable
            if (error as? CrewFailure) == .unauthenticated { authenticationLost(expected: expected) }
        }
    }
    public func unregisterPush() async {
        guard phase == .connected, let rest else { return }
        let expected = generation
        do {
            try await rest.unregisterPush()
            guard generation == expected else { return }
            pushDelivery = .disabled
        } catch {
            guard generation == expected else { return }
            pushDelivery = .unavailable
            if (error as? CrewFailure) == .unauthenticated { authenticationLost(expected: expected) }
        }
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
        try? await rest?.unregisterPush()
        await flushDrafts(); suspend(); await session?.invalidate()
        clearPrivateImageDrafts(); clearConnection(); session = nil; rest = nil; server = ""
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
        clearPrivateImageDrafts(); clearConnection(); phase = .pairing
    }
    private func loadRequests() async {
        let expected = generation
        let values = await journal?.allEntries() ?? []
        if generation == expected { requests = values }
    }
    private func clearPrivateImageDrafts() {
        let files = (try? FileManager.default.contentsOfDirectory(at: directory, includingPropertiesForKeys: nil)) ?? []
        for file in files where file.pathExtension == "json" && (file.lastPathComponent.hasPrefix("image-") || file.lastPathComponent.hasPrefix("turn-")) {
            try? FileManager.default.removeItem(at: file)
        }
    }
    private func clearConnection() {
        providerAccounts = nil; providerOperationKey = nil; providerNotice = nil
        notificationInbox = nil; notificationNotice = nil; notificationNavigation = nil; pushDelivery = .notEnabled
        suspend(); screens = [:]; commands = nil; journal = nil; devices = []; imageModels = []; models = []; registeredProfiles = []; members = []; jobs = []; requests = []; invitation = nil
    }
}
