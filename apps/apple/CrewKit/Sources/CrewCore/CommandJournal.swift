import CrewAPI
import Foundation
#if canImport(CryptoKit)
import CryptoKit
#endif
#if canImport(Darwin)
import Darwin
#else
import Glibc
#endif

public enum CommandDigest {
    public static func sha256(_ body: Data) throws -> String {
        #if canImport(CryptoKit)
        return SHA256.hash(data: body).map { String(format: "%02x", $0) }.joined()
        #else
        throw CrewFailure.unsupportedPlatform
        #endif
    }
}

public enum JournalTarget: Codable, Hashable, Sendable {
    case createJob(memberID: String, jobID: String)
    case command(jobID: String)
    case createAgent

    public var jobID: String? {
        switch self { case .createJob(_, let id), .command(let id): id; case .createAgent: nil }
    }
}

public enum JournalAcknowledgement: Sendable {
    case job(Components.Schemas.CommandReceipt)
    case agent(Components.Schemas.Member)
}

public struct JournalEntry: Codable, Sendable, Identifiable {
    public enum Phase: String, Codable, Sendable { case draft, dispatchedUnknown, acknowledged }
    public var id: String { commandID }
    public let commandID: String
    public let target: JournalTarget
    public let exactBody: Data
    public let payloadDigest: String
    public let createdAt: Date
    public fileprivate(set) var phase: Phase
    public fileprivate(set) var acknowledgement: JournalAcknowledgement?
    public var receipt: Components.Schemas.CommandReceipt? {
        if case .job(let value) = acknowledgement { value } else { nil }
    }
    public var member: Components.Schemas.Member? {
        if case .agent(let value) = acknowledgement { value } else { nil }
    }
    init(commandID: String, target: JournalTarget, exactBody: Data, payloadDigest: String, createdAt: Date, phase: Phase, acknowledgement: JournalAcknowledgement?) {
        self.commandID = commandID; self.target = target; self.exactBody = exactBody; self.payloadDigest = payloadDigest
        self.createdAt = createdAt; self.phase = phase; self.acknowledgement = acknowledgement
    }
    private enum CodingKeys: String, CodingKey { case commandID, target, exactBody, payloadDigest, createdAt, phase, receipt, member }
    public init(from decoder: any Decoder) throws {
        let values = try decoder.container(keyedBy: CodingKeys.self)
        commandID = try values.decode(String.self, forKey: .commandID)
        target = try values.decode(JournalTarget.self, forKey: .target)
        exactBody = try values.decode(Data.self, forKey: .exactBody)
        payloadDigest = try values.decode(String.self, forKey: .payloadDigest)
        createdAt = try values.decode(Date.self, forKey: .createdAt)
        phase = try values.decode(Phase.self, forKey: .phase)
        let receipt = try values.decodeIfPresent(Components.Schemas.CommandReceipt.self, forKey: .receipt)
        let member = try values.decodeIfPresent(Components.Schemas.Member.self, forKey: .member)
        guard receipt == nil || member == nil else { throw CrewFailure.invalidResponse }
        if let receipt { acknowledgement = .job(receipt) }
        else if let member { acknowledgement = .agent(member) }
        else { acknowledgement = nil }
    }
    public func encode(to encoder: any Encoder) throws {
        var values = encoder.container(keyedBy: CodingKeys.self)
        try values.encode(commandID, forKey: .commandID); try values.encode(target, forKey: .target)
        try values.encode(exactBody, forKey: .exactBody); try values.encode(payloadDigest, forKey: .payloadDigest)
        try values.encode(createdAt, forKey: .createdAt); try values.encode(phase, forKey: .phase)
        try values.encodeIfPresent(receipt, forKey: .receipt); try values.encodeIfPresent(member, forKey: .member)
    }
}

/// Stores intent before dispatch. Reading or reopening this actor never sends a request.
public actor CommandJournal {
    public typealias Digest = @Sendable (Data) throws -> String
    private struct Document: Codable {
        let version: Int
        let server: String
        let deviceID: String
        var entries: [JournalEntry]
    }
    private let lock: JournalFile.Lock
    private let directory: URL
    public let server: String
    public let deviceID: String
    private let digest: Digest
    private var entries: [JournalEntry]

    public init(directory: URL, endpoint: CrewEndpoint, deviceID: String,
                digest: @escaping Digest = CommandDigest.sha256) throws {
        self.lock = try JournalFile.Lock(directory: directory)
        self.directory = directory
        self.server = endpoint.identity
        self.deviceID = try ContractValidation.identifier(deviceID)
        self.digest = digest
        let data = try JournalFile.read(directory: directory)
        if let data {
            let filtered = try Self.retireImageCreates(data)
            let document = try CrewJSON.decoder().decode(Document.self, from: filtered ?? data)
            guard document.version == 1, document.server == endpoint.identity,
                  document.deviceID == self.deviceID, document.entries.count <= 100 else { throw CrewFailure.conflict }
            var ids = Set<String>()
            for entry in document.entries {
                guard try ContractValidation.identifier(entry.commandID) == entry.commandID,
                      ids.insert(entry.commandID).inserted,
                      try CanonicalCommandJSON.normalize(entry.exactBody) == entry.exactBody,
                      try digest(Self.receiptPayload(entry.exactBody, target: entry.target)) == entry.payloadDigest else { throw CrewFailure.invalidResponse }
                try Self.validateBody(entry)
                try ContractValidation.digest(entry.payloadDigest)
                guard (entry.phase == .acknowledged) == (entry.acknowledgement != nil) else { throw CrewFailure.invalidResponse }
                if let receipt = entry.receipt { try Self.matches(receipt, entry: entry, deviceID: self.deviceID) }
                if let member = entry.member { try Self.matches(member, entry: entry) }
            }
            if let filtered { try JournalFile.write(filtered, directory: directory) }
            entries = document.entries
        } else { entries = [] }
    }

    private static func retireImageCreates(_ data: Data) throws -> Data? {
        guard var raw = try JSONSerialization.jsonObject(with: data) as? [String: Any],
              let entries = raw["entries"] as? [[String: Any]] else { throw CrewFailure.invalidResponse }
        let retained = entries.filter { entry in
            guard let target = entry["target"] as? [String: Any], target.count == 1,
                  target["createAgent"] is [String: Any],
                  let encoded = entry["exactBody"] as? String, let bytes = Data(base64Encoded: encoded),
                  let body = try? JSONSerialization.jsonObject(with: bytes) as? [String: Any]
            else { return true }
            return body["engine"] as? String != "image"
        }
        guard retained.count != entries.count else { return nil }
        raw["entries"] = retained
        return try JSONSerialization.data(withJSONObject: raw)
    }

    public func allEntries() -> [JournalEntry] { entries }
    public func reconciliationCandidates() -> [JournalEntry] {
        entries.filter { entry in
            if entry.phase == .dispatchedUnknown { return true }
            guard let receipt = entry.receipt else { return false }
            switch receipt.outcome { case .case1, .case4: return true; case .case2, .case3: return false }
        }
    }
    public func forgetSettled() throws { try replace(entries.filter(Self.isUnsettled)) }
    private static func isUnsettled(_ entry: JournalEntry) -> Bool {
        if entry.member != nil { return false }
        guard let receipt = entry.receipt else { return true }
        switch receipt.outcome { case .case2, .case3: return false; default: return true }
    }

    @discardableResult public func prepare(_ command: Components.Schemas.JobCommand, jobID: String) throws -> JournalEntry {
        try ContractValidation.command(command)
        return try prepare(commandID: command.commandId, target: .command(jobID: ContractValidation.identifier(jobID)), body: CanonicalCommandJSON.encode(command))
    }
    @discardableResult public func saveDraft(_ command: Components.Schemas.JobCommand, jobID: String) throws -> JournalEntry {
        try ContractValidation.command(command)
        let target = JournalTarget.command(jobID: try ContractValidation.identifier(jobID))
        guard let index = entries.firstIndex(where: { $0.commandID == command.commandId }) else {
            return try prepare(command, jobID: jobID)
        }
        guard entries[index].phase == .draft, entries[index].target == target else { throw CrewFailure.conflict }
        let body = try CanonicalCommandJSON.encode(command)
        let hash = try digest(Self.receiptPayload(body, target: target))
        try ContractValidation.digest(hash)
        let entry = JournalEntry(commandID: command.commandId, target: target, exactBody: body,
            payloadDigest: hash, createdAt: entries[index].createdAt, phase: .draft, acknowledgement: nil)
        var next = entries; next[index] = entry
        try replace(next)
        return entry
    }
    @discardableResult public func prepare(_ command: Components.Schemas.CreateJob, memberID: String) throws -> JournalEntry {
        let jobID = try ContractValidation.identifier(command.jobId)
        guard jobID == command.jobId, try ContractValidation.identifier(command.commandId) == command.commandId else { throw CrewFailure.invalidInput }
        try ContractValidation.text(command.title, bytes: 200, nonempty: true)
        try ContractValidation.text(command.text, bytes: 65_536, nonempty: true)
        return try prepare(commandID: command.commandId, target: .createJob(memberID: ContractValidation.identifier(memberID), jobID: jobID), body: CanonicalCommandJSON.encode(command))
    }
    public func prepareMember(requestID: String, displayName: String, profile: String, engine: Components.Schemas.CreateMember.EnginePayload, instructions: String?) throws -> JournalEntry {
        let body = Components.Schemas.CreateMember(displayName: displayName, requestId: requestID, engine: engine, profile: profile, instructions: instructions)
        try ContractValidation.agentCreation(body)
        return try prepare(commandID: requestID, target: .createAgent, body: CanonicalCommandJSON.encode(body))
    }
    @discardableResult public func prepareAgent(requestID: String, displayName: String, instructions: String?, model: Components.Schemas.QualifiedModel) throws -> JournalEntry {
        try ContractValidation.model(model)
        guard model.readiness == .ready else { throw CrewFailure.unavailable }
        return try prepareMember(requestID: ContractValidation.identifier(requestID), displayName: displayName,
                                 profile: model.profileId, engine: .pi, instructions: instructions)
    }
    private func prepare(commandID: String, target: JournalTarget, body: Data) throws -> JournalEntry {
        let id = try ContractValidation.identifier(commandID)
        if let previous = entries.first(where: { $0.commandID == id }) {
            guard previous.target == target, previous.exactBody == body else { throw CrewFailure.conflict }
            return previous
        }
        let unsettled = entries.filter(Self.isUnsettled)
        guard unsettled.count < 100 else { throw CrewFailure.capacity }
        let hash = try digest(Self.receiptPayload(body, target: target))
        try ContractValidation.digest(hash)
        let entry = JournalEntry(commandID: id, target: target, exactBody: body, payloadDigest: hash,
                                 createdAt: Date(), phase: .draft, acknowledgement: nil)
        let retained = entries.count < 100 ? entries : unsettled
        do { try replace(retained + [entry]) }
        catch CrewFailure.capacity where retained.count != unsettled.count {
            try replace(unsettled + [entry])
        }
        return entry
    }

    /// Called only by an explicit Send/Retry action, before handing bytes to transport.
    public func beginExplicitDispatch(commandID: String) throws -> JournalEntry {
        guard let index = entries.firstIndex(where: { $0.commandID == commandID }) else { throw CrewFailure.notFound }
        guard entries[index].phase != .acknowledged else { throw CrewFailure.conflict }
        var next = entries
        next[index].phase = .dispatchedUnknown
        try replace(next)
        return next[index]
    }

    public func acknowledge(_ receipt: Components.Schemas.CommandReceipt) throws {
        guard let index = entries.firstIndex(where: { $0.commandID == receipt.commandId }) else { throw CrewFailure.notFound }
        try Self.matches(receipt, entry: entries[index], deviceID: deviceID)
        guard entries[index].phase != .draft else { throw CrewFailure.conflict }
        if let previous = entries[index].receipt {
            guard previous.admissionSequence == receipt.admissionSequence else { throw CrewFailure.conflict }
            if case .case1 = receipt.outcome { return }
            switch previous.outcome {
            case .case2, .case3:
                guard previous == receipt else { throw CrewFailure.conflict }
                return
            default: break
            }
        }
        var next = entries
        next[index].phase = .acknowledged; next[index].acknowledgement = .job(receipt)
        try replace(next)
    }

    public func acknowledge(_ result: JournalAcknowledgement, commandID: String) throws {
        switch result {
        case .job(let receipt):
            guard receipt.commandId == commandID else { throw CrewFailure.conflict }
            try acknowledge(receipt)
        case .agent(let member):
            guard let index = entries.firstIndex(where: { $0.commandID == commandID }) else { throw CrewFailure.notFound }
            try Self.matches(member, entry: entries[index])
            guard entries[index].phase != .draft else { throw CrewFailure.conflict }
            if let previous = entries[index].member {
                guard previous.memberId == member.memberId else { throw CrewFailure.conflict }
                return
            }
            var next = entries
            next[index].phase = .acknowledged; next[index].acknowledgement = .agent(member)
            try replace(next)
        }
    }
    public func discardUnsent(commandID: String) throws {
        guard let entry = entries.first(where: { $0.commandID == commandID }) else { return }
        guard entry.phase == .draft else { throw CrewFailure.conflict }
        try replace(entries.filter { $0.commandID != commandID })
    }

    private func replace(_ next: [JournalEntry]) throws {
        let data = try CrewJSON.encoder().encode(Document(version: 1, server: server, deviceID: deviceID, entries: next))
        try JournalFile.write(data, directory: directory)
        entries = next
    }
    private struct CreationPayload: Encodable {
        let kind = "create"
        let memberId: String
        let jobId: String
        let commandId: String
        let title: String
        let text: String
    }
    private static func receiptPayload(_ body: Data, target: JournalTarget) throws -> Data {
        switch target {
        case .createAgent: return body
        case .command:
            let command = try CrewJSON.decoder().decode(Components.Schemas.JobCommand.self, from: body)
            return try CanonicalCommandJSON.encode(command.action)
        case .createJob(let memberID, _):
            let command = try CrewJSON.decoder().decode(Components.Schemas.CreateJob.self, from: body)
            return try CanonicalCommandJSON.encode(CreationPayload(memberId: memberID, jobId: command.jobId,
                commandId: command.commandId, title: command.title, text: command.text))
        }
    }
    private static func matches(_ receipt: Components.Schemas.CommandReceipt, entry: JournalEntry, deviceID: String) throws {
        guard receipt.commandId == entry.commandID, receipt.jobId == entry.target.jobID,
              receipt.deviceId == deviceID, receipt.payloadDigest == entry.payloadDigest else { throw CrewFailure.conflict }
        try ContractValidation.receipt(receipt)
    }
    private static func matches(_ member: Components.Schemas.Member, entry: JournalEntry) throws {
        guard case .createAgent = entry.target else { throw CrewFailure.conflict }
        let body = try CrewJSON.decoder().decode(Components.Schemas.CreateMember.self, from: entry.exactBody)
        try ContractValidation.createdAgent(member, body: body)
    }
    private static func validateBody(_ entry: JournalEntry) throws {
        if let jobID = entry.target.jobID { _ = try ContractValidation.identifier(jobID) }
        switch entry.target {
        case .createAgent:
            let body = try CrewJSON.decoder().decode(Components.Schemas.CreateMember.self, from: entry.exactBody)
            guard body.requestId == entry.commandID else { throw CrewFailure.invalidResponse }
            try ContractValidation.agentCreation(body)
        case .createJob(let memberID, let jobID):
            _ = try ContractValidation.identifier(memberID)
            let body = try CrewJSON.decoder().decode(Components.Schemas.CreateJob.self, from: entry.exactBody)
            guard body.commandId.lowercased() == entry.commandID, body.jobId.lowercased() == jobID else { throw CrewFailure.invalidResponse }
            try ContractValidation.text(body.title, bytes: 200, nonempty: true)
            try ContractValidation.text(body.text, bytes: 65_536, nonempty: true)
        case .command:
            let body = try CrewJSON.decoder().decode(Components.Schemas.JobCommand.self, from: entry.exactBody)
            guard body.commandId.lowercased() == entry.commandID else { throw CrewFailure.invalidResponse }
            try ContractValidation.command(body)
        }
    }
}

private enum JournalFile {
    final class Lock: Sendable {
        private let descriptor: Int32
        init(directory: URL) throws {
            let parent = try JournalFile.openDirectory(directory)
            defer { close(parent) }
            descriptor = openat(parent, ".journal.lock", O_WRONLY | O_CREAT | O_NOFOLLOW | O_NONBLOCK, 0o600)
            guard descriptor >= 0 else { throw CrewFailure.unavailable }
            var metadata = stat()
            guard fstat(descriptor, &metadata) == 0, metadata.st_mode & S_IFMT == S_IFREG,
                  flock(descriptor, LOCK_EX | LOCK_NB) == 0 else {
                close(descriptor); throw CrewFailure.conflict
            }
        }
        deinit { close(descriptor) }
    }
    private static let maximumBytes = 8 * 1024 * 1024
    private static func openDirectory(_ directory: URL) throws -> Int32 {
        guard directory.isFileURL else { throw CrewFailure.invalidInput }
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])
        let descriptor = open(directory.path, O_RDONLY | O_DIRECTORY | O_NOFOLLOW)
        guard descriptor >= 0 else { throw CrewFailure.unavailable }
        guard fchmod(descriptor, 0o700) == 0 else { close(descriptor); throw CrewFailure.unavailable }
        return descriptor
    }
    static func read(directory: URL) throws -> Data? {
        let parent = try openDirectory(directory)
        defer { close(parent) }
        let file = openat(parent, "commands.json", O_RDONLY | O_NOFOLLOW | O_NONBLOCK)
        guard file >= 0 else {
            if errno == ENOENT { return nil }
            throw CrewFailure.unavailable
        }
        defer { close(file) }
        var metadata = stat()
        guard fstat(file, &metadata) == 0, metadata.st_mode & S_IFMT == S_IFREG,
              metadata.st_mode & 0o777 == 0o600, metadata.st_size >= 0, metadata.st_size <= maximumBytes else { throw CrewFailure.invalidResponse }
        let handle = FileHandle(fileDescriptor: file, closeOnDealloc: false)
        let data = try handle.read(upToCount: maximumBytes + 1) ?? Data()
        guard data.count <= maximumBytes else { throw CrewFailure.invalidResponse }
        return data
    }
    static func write(_ data: Data, directory: URL) throws {
        guard data.count <= maximumBytes else { throw CrewFailure.capacity }
        let parent = try openDirectory(directory)
        defer { close(parent) }
        let temporary = ".commands-" + UUID().uuidString
        let file = openat(parent, temporary, O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW, 0o600)
        guard file >= 0 else { throw CrewFailure.unavailable }
        defer { close(file); unlinkat(parent, temporary, 0) }
        guard fchmod(file, 0o600) == 0 else { throw CrewFailure.unavailable }
        let handle = FileHandle(fileDescriptor: file, closeOnDealloc: false)
        try handle.write(contentsOf: data)
        guard fsync(file) == 0, renameat(parent, temporary, parent, "commands.json") == 0,
              fsync(parent) == 0 else { throw CrewFailure.unavailable }
    }
}
