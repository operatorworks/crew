import CrewAPI
import Foundation
import OpenAPIRuntime

/// All failures leaving this actor are bounded CrewFailure values or read cancellation.
public actor NativeREST {
    public let session: CredentialSession
    private let transport: any ClientTransport
    private let deviceID: String?
    public init(session: CredentialSession, transport: any ClientTransport = LiveRESTTransport(), deviceID: String? = nil) {
        self.session = session; self.transport = transport; self.deviceID = deviceID
    }
    private func client(exactBody: Data? = nil, deviceID: String? = nil) -> Client {
        Client(serverURL: session.endpoint.url,
               configuration: .init(dateTranscoder: CrewDateTranscoder(), jsonEncodingOptions: [.sortedKeys, .withoutEscapingSlashes]),
               transport: NativeTransport(endpoint: session.endpoint, session: session, underlying: transport, exactRequestBody: exactBody, requiredDeviceID: deviceID ?? self.deviceID))
    }
    private func perform<T: Sendable>(mutation: Bool = false, exactBody: Data? = nil, deviceID: String? = nil,
                                      _ operation: @Sendable (Client) async throws -> T) async throws -> T {
        do { return try await operation(client(exactBody: exactBody, deviceID: deviceID)) }
        catch {
            var cause = error
            for _ in 0..<4 {
                guard let wrapper = cause as? OpenAPIRuntime.ClientError else { break }
                cause = wrapper.underlyingError
            }
            if cause is CancellationError {
                if mutation { throw CrewFailure.unknownOutcome }
                throw CancellationError()
            }
            let bounded = (cause as? CrewFailure) ?? (cause is DecodingError ? .invalidResponse : .unavailable)
            if mutation && (bounded == .unavailable || bounded == .invalidResponse) {
                throw CrewFailure.unknownOutcome
            }
            throw bounded
        }
    }

    private func decodedBody<T: Decodable>(_ type: T.Type, from data: Data) throws -> T {
        do { return try CrewJSON.decoder().decode(type, from: data) }
        catch { throw CrewFailure.invalidInput }
    }

    /// Uses only the pending request already persisted by CredentialSession.
    public func redeemPreparedPairing() async throws -> Components.Schemas.Device {
        guard case .pending(let pending) = try await session.enrollment() else { throw CrewFailure.conflict }
        let session = session
        return try await perform(mutation: true) { client in
            let device = try await client.pairDevice(.init(body: .json(pending.request))).created.body.json
            try ContractValidation.enrollmentResponse(device, request: pending.request)
            try await session.finishPairing(device)
            return device
        }
    }
    public func hostedTurn(member: String, conversation: String, request: String, text: String? = nil) async throws -> Components.Schemas.SendHostedTurnResponse {
        let receipt: Components.Schemas.SendHostedTurnResponse = try await perform(mutation: text != nil) { client in
            if let text {
                return try await client.sendHostedTurn(path: .init(memberId: member, conversationId: conversation, requestId: request), body: .json(.init(text: text))).accepted.body.json
            }
            return try await client.hostedTurn(path: .init(memberId: member, conversationId: conversation, requestId: request)).ok.body.json
        }
        guard receipt.conversationId == conversation, receipt.requestId == request else { throw CrewFailure.invalidResponse }
        return receipt
    }
    public func imageModels() async throws -> [Components.Schemas.ListImageModelsResponse.ModelsPayloadPayload] {
        try await perform { client in
            let models = try await client.listImageModels(.init()).ok.body.json.models
            guard Set(models.map(\.profile)).count == models.count else { throw CrewFailure.invalidResponse }
            return models
        }
    }
    public func imageGenerations(member: String) async throws -> [Components.Schemas.GenerateImageResponse] {
        try await perform { client in
            let items = try await client.listImages(path: .init(memberId: member)).ok.body.json.generations
            guard items.count <= 256, items.allSatisfy({ $0.memberId == member }) else { throw CrewFailure.invalidResponse }
            return items
        }
    }
    public func uploadImage(_ data: Data, key: String) async throws -> Components.Schemas.UploadImageResponse {
        try await perform(mutation: true) { client in
            let body: Operations.UploadImage.Input.Body = data.starts(with: [137,80,78,71]) ? .png(HTTPBody(data)) : .jpeg(HTTPBody(data))
            return try await client.uploadImage(headers: .init(idempotencyKey: key), body: body).created.body.json
        }
    }
    public func generateImage(member: String, _ body: Components.Schemas.GenerateImageBody) async throws -> Components.Schemas.GenerateImageResponse {
        try await perform(mutation: true) { client in
            let result = try await client.generateImage(path: .init(memberId: member), body: .json(body)).accepted.body.json
            guard result.memberId == member, result.id == body.id else { throw CrewFailure.invalidResponse }
            return result
        }
    }
    public func imageContent(_ result: Components.Schemas.GenerateImageResponse) async throws -> Data {
        let id = try ContractValidation.identifier(result.id)
        guard result.status == .succeeded, (1...4096).contains(result.settings.width), (1...4096).contains(result.settings.height) else { throw CrewFailure.invalidResponse }
        return try await perform { client in
            let body = try await client.imageContent(path: .init(memberId: result.memberId, generationId: id)).ok.body.png
            let png = try await Data(collecting: body, upTo: 8 * 1024 * 1024)
            func dimension(_ offset: Int) -> Int { png[offset..<offset+4].reduce(0) { $0 * 256 + Int($1) } }
            guard png.count >= 33, png.count == result.bytes, png[12..<16] == Data("IHDR".utf8),
                  dimension(16) == result.settings.width, dimension(20) == result.settings.height,
                  try CommandDigest.sha256(png) == result.digest else { throw CrewFailure.invalidResponse }
            return png
        }
    }
    public func cancelImage(member: String, id: String) async throws {
        _ = try await perform(mutation: true) { client in
            try await client.cancelImage(path: .init(memberId: member, generationId: id), body: .json(.init())).ok.body.json
        }
    }
    public func deleteImage(member: String, id: String) async throws {
        _ = try await perform(mutation: true) { client in
            try await client.deleteImage(path: .init(memberId: member, generationId: id)).ok.body.json
        }
    }
    public func devices() async throws -> [Components.Schemas.Device] {
        try await perform { client in
            let values = try await client.listDevices(.init()).ok.body.json.devices
            guard values.count <= 32, Set(values.map(\.deviceId)).count == values.count else { throw CrewFailure.invalidResponse }
            for value in values { try ContractValidation.device(value) }
            return values
        }
    }
    public func createInvitation() async throws -> Components.Schemas.CreatePairingResponse {
        do {
            return try await perform(mutation: true) { client in
                let value = try await client.createPairing(.init(body: .json(.init()))).created.body.json
                guard (try? EnrollmentSecret.validate(value.invitation)) != nil else { throw CrewFailure.invalidResponse }
                return value
            }
        } catch CrewFailure.unknownOutcome { throw CrewFailure.invitationOutcomeUnknown }
    }
    public func revokeDevice(_ deviceID: String) async throws -> Components.Schemas.RevokedDevice {
        let id = try ContractValidation.identifier(deviceID)
        let ownID = try await session.deviceID()
        let value = try await perform(mutation: true) { client in
            let value = try await client.revokeDevice(.init(path: .init(deviceId: id), body: .json(.init()))).ok.body.json
            guard value.deviceId == id else { throw CrewFailure.invalidResponse }
            try ContractValidation.text(value.name, bytes: 200, nonempty: true)
            return value
        }
        if id == ownID { await session.invalidate() }
        return value
    }
    public func providerSettings() async throws -> Components.Schemas.ProviderSettingsResponse {
        try await perform { try await $0.providerSettings(.init()).ok.body.json }
    }
    public func providerOperation(_ id: String) async throws -> Components.Schemas.ProviderOperationResponse {
        try await perform { try await $0.providerOperation(.init(path: .init(operationId: id))).ok.body.json }
    }
    public func saveProvider(_ name: String, body: Components.Schemas.SaveProviderBody) async throws -> Components.Schemas.ProviderOperationResponse {
        guard let provider = Operations.SaveProvider.Input.Path.ProviderPayload(rawValue: name),
              session.endpoint.url.scheme == "https" else { throw CrewFailure.invalidInput }
        return try await perform(mutation: true) { client in
            try await client.saveProvider(.init(path: .init(provider: provider), body: .json(body))).accepted.body.json
        }
    }
    public func testProvider(_ name: String, template: String, policyDigest: String, revision: Int, operation: String) async throws -> Components.Schemas.ProviderOperationResponse {
        guard let provider = Operations.TestProvider.Input.Path.ProviderPayload(rawValue: name) else { throw CrewFailure.invalidInput }
        return try await perform(mutation: true) { client in
            try await client.testProvider(.init(path: .init(provider: provider),
                body: .json(.init(expectedRevision: revision, operationId: operation, templateId: template, policyDigest: policyDigest)))).accepted.body.json
        }
    }
    public func removeProvider(_ name: String, revision: Int, operation: String) async throws -> Components.Schemas.ProviderOperationResponse {
        guard let provider = Operations.RemoveProvider.Input.Path.ProviderPayload(rawValue: name) else { throw CrewFailure.invalidInput }
        return try await perform(mutation: true) { client in
            try await client.removeProvider(.init(path: .init(provider: provider),
                headers: .init(idempotencyKey: operation, ifMatch: String(revision)))).accepted.body.json
        }
    }
    public func models() async throws -> [Components.Schemas.QualifiedModel] {
        try await modelCatalog().models
    }
    public func modelCatalog() async throws -> Components.Schemas.ListModelsResponse {
        try await perform { client in
            let catalog = try await client.listModels(.init()).ok.body.json
            let values = catalog.models
            guard values.count <= 3, Set(values.map(\.profileId)).count == values.count,
                  Set(values.map(\.modelId)).count == values.count else { throw CrewFailure.invalidResponse }
            for value in values { try ContractValidation.model(value) }
            return catalog
        }
    }
    public func hostedProfiles() async throws -> Components.Schemas.ListHostedProfilesResponse.RegisteredProfilesPayload {
        try await perform { client in
            let catalog = try await client.listHostedProfiles(.init()).ok.body.json
            for registered in catalog.registeredProfiles {
                try ContractValidation.text(registered.profile, bytes: 128, nonempty: true)
            }
            return catalog.registeredProfiles
        }
    }
    public func notifications(before: Int? = nil, limit: Int = 50) async throws -> Components.Schemas.NotificationInbox {
        guard (1...100).contains(limit) else { throw CrewFailure.invalidInput }
        if let before, !(1...ContractValidation.maximumSequence).contains(before) { throw CrewFailure.invalidInput }
        return try await perform { client in
            let value = try await client.notificationInbox(.init(query: .init(before: before, limit: limit))).ok.body.json
            _ = try ContractValidation.identifier(value.serverId)
            try ContractValidation.sequence(value.unreadCount)
            guard value.items.count <= limit, Set(value.items.map(\.notificationId)).count == value.items.count,
                  value.unreadCount >= value.items.filter({ !$0.read }).count else { throw CrewFailure.invalidResponse }
            var previous = before
            for item in value.items {
                _ = try ContractValidation.identifier(item.notificationId)
                _ = try ContractValidation.identifier(item.jobId)
                try ContractValidation.sequence(item.eventSequence)
                guard item.eventSequence > 0, (1...ContractValidation.maximumSequence).contains(item.sequence),
                      previous.map({ item.sequence < $0 }) ?? true else { throw CrewFailure.invalidResponse }
                previous = item.sequence
            }
            if let next = value.next {
                guard next == value.items.last?.sequence else { throw CrewFailure.invalidResponse }
            }
            return value
        }
    }
    public func markNotificationsRead(jobID: String, through: Int) async throws -> Components.Schemas.MarkNotificationsRead {
        let id = try ContractValidation.identifier(jobID)
        guard (0...ContractValidation.maximumSequence).contains(through) else { throw CrewFailure.invalidInput }
        return try await perform { client in
            let value = try await client.markNotificationsRead(.init(body: .json(.init(jobId: id, through: through)))).ok.body.json
            guard value.jobId == id, value.through >= through else { throw CrewFailure.invalidResponse }
            try ContractValidation.sequence(value.through)
            return value
        }
    }
    public func registerPush(token: Data, topic: String, environment: String) async throws {
        guard (32...100).contains(token.count),
              let topic = Components.Schemas.RegisterPushBody.TopicPayload(rawValue: topic),
              let environment = Components.Schemas.RegisterPushBody.EnvironmentPayload(rawValue: environment) else { throw CrewFailure.invalidInput }
        let body = Components.Schemas.RegisterPushBody(token: token.map { String(format: "%02x", $0) }.joined(), topic: topic, environment: environment)
        try await registerPush(body)
    }
    public func openNotification(_ hint: NotificationHint) async throws -> Components.Schemas.JobSnapshot {
        // Match the paired device before network access. The fresh authenticated
        // inbox binds the configured endpoint to its installation identity.
        guard try await session.deviceID() == hint.deviceId else { throw CrewFailure.invalidInput }
        let inbox = try await notifications(limit: 1)
        guard inbox.serverId == hint.serverId else { throw CrewFailure.invalidInput }
        return try await snapshot(jobID: hint.jobId)
    }
    public func jobs(after: String? = nil, limit: Int = 100) async throws -> Components.Schemas.ListJobsResponse {
        guard (1...100).contains(limit) else { throw CrewFailure.invalidInput }
        let after = try after.map(ContractValidation.identifier)
        return try await perform { client in
            let value = try await client.listJobs(.init(query: .init(limit: limit, after: after))).ok.body.json
            guard value.jobs.count <= limit, Set(value.jobs.map(\.jobId)).count == value.jobs.count else { throw CrewFailure.invalidResponse }
            for job in value.jobs { try ContractValidation.job(job, jobID: job.jobId) }
            if let next = value.next {
                guard next == value.jobs.last?.jobId else { throw CrewFailure.invalidResponse }
                _ = try ContractValidation.identifier(next)
            }
            return value
        }
    }
    public func snapshot(jobID: String) async throws -> Components.Schemas.JobSnapshot {
        let id = try ContractValidation.identifier(jobID)
        return try await perform { client in
            let value = try await client.job(.init(path: .init(jobId: id))).ok.body.json
            try ContractValidation.snapshot(value, jobID: id)
            return value
        }
    }
    public func history(jobID: String, after: Int = 0, limit: Int = 100) async throws -> Components.Schemas.JobHistoryResponse {
        let id = try ContractValidation.identifier(jobID)
        try ContractValidation.sequence(after)
        guard (1...100).contains(limit) else { throw CrewFailure.invalidInput }
        return try await perform { client in
            let value = try await client.jobHistory(.init(path: .init(jobId: id), query: .init(limit: limit, after: after))).ok.body.json
            guard value.events.count <= limit else { throw CrewFailure.invalidResponse }
            var sequence = after
            for event in value.events {
                try ContractValidation.event(event, jobID: id)
                guard sequence < ContractValidation.maximumSequence, event.sequence == sequence + 1 else { throw CrewFailure.cursorExpired }
                sequence = event.sequence
            }
            if let next = value.next {
                guard !value.events.isEmpty, next == sequence else { throw CrewFailure.invalidResponse }
            }
            return value
        }
    }

    public func artifact(jobID: String, artifactID: String) async throws -> Components.Schemas.JobArtifact {
        let jobID = try ContractValidation.identifier(jobID), artifactID = try ContractValidation.identifier(artifactID)
        return try await perform { client in
            let value = try await client.jobArtifact(.init(path: .init(jobId: jobID, artifactId: artifactID))).ok.body.json
            try ContractValidation.artifact(value, jobID: jobID, artifactID: artifactID)
            return value
        }
    }
    public func members(after: String? = nil, limit: Int = 100) async throws -> Components.Schemas.MemberPage {
        guard (1...100).contains(limit) else { throw CrewFailure.invalidInput }
        let after = try after.map(ContractValidation.identifier)
        return try await perform { client in
            let value = try await client.listMembers(.init(query: .init(limit: limit, after: after))).ok.body.json
            guard value.members.count <= limit, Set(value.members.map(\.memberId)).count == value.members.count else { throw CrewFailure.invalidResponse }
            for member in value.members { try ContractValidation.member(member) }
            if let next = value.next {
                guard next == value.members.last?.memberId else { throw CrewFailure.invalidResponse }
                _ = try ContractValidation.identifier(next)
            }
            return value
        }
    }
    public func registerPush(_ value: Components.Schemas.RegisterPushBody) async throws {
        guard (64...200).contains(value.token.utf8.count), value.token.utf8.count % 2 == 0,
              value.token.utf8.allSatisfy({ (48...57).contains($0) || (97...102).contains($0) }) else { throw CrewFailure.invalidInput }
        try await perform(mutation: true) { client in
            let result = try await client.registerPush(.init(body: .json(value))).ok.body.json
            guard result.registered else { throw CrewFailure.invalidResponse }
        }
    }
    public func unregisterPush() async throws {
        try await perform(mutation: true) { client in
            let result = try await client.unregisterPush(.init()).ok.body.json
            guard !result.registered else { throw CrewFailure.invalidResponse }
        }
    }

    /// A 404 receipt leaves the original outcome unknown. This method never posts.
    public func receipt(for entry: JournalEntry, deviceID: String) async throws -> Components.Schemas.CommandReceipt? {
        guard let jobID = entry.target.jobID else { return nil }
        do {
            return try await perform(deviceID: deviceID) { client in
                let value = try await client.jobCommandStatus(.init(path: .init(jobId: jobID, commandId: entry.commandID))).ok.body.json
                try Self.matches(value, entry: entry)
                guard value.deviceId == deviceID else { throw CrewFailure.invalidResponse }
                return value
            }
        } catch CrewFailure.notFound { return nil }
    }
    /// The caller must persist dispatchedUnknown with beginExplicitDispatch first.
    public func dispatch(_ entry: JournalEntry, deviceID: String) async throws -> JournalAcknowledgement {
        guard entry.phase == .dispatchedUnknown, try CanonicalCommandJSON.normalize(entry.exactBody) == entry.exactBody else { throw CrewFailure.invalidInput }
        guard try await session.deviceID() == deviceID else { throw CrewFailure.conflict }
        switch entry.target {
        case .createAgent:
            let body = try decodedBody(Components.Schemas.CreateMember.self, from: entry.exactBody)
            try ContractValidation.agentCreation(body)
            guard body.requestId == entry.commandID else { throw CrewFailure.conflict }
            return try await perform(mutation: true, exactBody: entry.exactBody, deviceID: deviceID) { client in
                let value = try await client.createMember(.init(body: .json(body))).created.body.json
                try ContractValidation.createdAgent(value, body: body)
                return .agent(value)
            }
        case .command(let jobID):
            let body = try decodedBody(Components.Schemas.JobCommand.self, from: entry.exactBody)
            try ContractValidation.command(body)
            guard body.commandId == entry.commandID else { throw CrewFailure.conflict }
            return try await perform(mutation: true, exactBody: entry.exactBody, deviceID: deviceID) { client in
                let value = try await client.jobCommand(.init(path: .init(jobId: jobID), body: .json(body))).accepted.body.json
                try Self.matches(value, entry: entry)
                guard value.deviceId == deviceID else { throw CrewFailure.invalidResponse }
                return .job(value)
            }
        case .createJob(let memberID, let jobID):
            let body = try decodedBody(Components.Schemas.CreateJob.self, from: entry.exactBody)
            guard body.commandId == entry.commandID, body.jobId == jobID else { throw CrewFailure.conflict }
            try ContractValidation.text(body.title, bytes: 200, nonempty: true)
            try ContractValidation.text(body.text, bytes: 65_536, nonempty: true)
            return try await perform(mutation: true, exactBody: entry.exactBody, deviceID: deviceID) { client in
                let value = try await client.createJob(.init(path: .init(memberId: memberID), body: .json(body))).accepted.body.json
                try Self.matches(value, entry: entry)
                guard value.deviceId == deviceID else { throw CrewFailure.invalidResponse }
                return .job(value)
            }
        }
    }
    private static func matches(_ value: Components.Schemas.CommandReceipt, entry: JournalEntry) throws {
        try ContractValidation.receipt(value)
        guard value.jobId == entry.target.jobID, value.commandId == entry.commandID,
              value.payloadDigest == entry.payloadDigest else { throw CrewFailure.invalidResponse }
    }
}
