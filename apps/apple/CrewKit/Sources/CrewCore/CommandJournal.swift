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

    public var jobID: String {
        switch self { case .createJob(_, let id), .command(let id): id }
    }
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
    public fileprivate(set) var receipt: Components.Schemas.CommandReceipt?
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
    private let server: String
    private let deviceID: String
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
            let document = try CrewJSON.decoder().decode(Document.self, from: data)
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
                guard (entry.phase == .acknowledged) == (entry.receipt != nil) else { throw CrewFailure.invalidResponse }
                if let receipt = entry.receipt { try Self.matches(receipt, entry: entry, deviceID: self.deviceID) }
            }
            entries = document.entries
        } else { entries = [] }
    }

    public func allEntries() -> [JournalEntry] { entries }
    public func reconciliationCandidates() -> [JournalEntry] {
        entries.filter { entry in
            if entry.phase == .dispatchedUnknown { return true }
            guard let receipt = entry.receipt else { return false }
            switch receipt.outcome { case .case1, .case4: return true; case .case2, .case3: return false }
        }
    }
    public func forgetSettled() throws {
        try replace(entries.filter { entry in
            guard let receipt = entry.receipt else { return true }
            switch receipt.outcome { case .case2, .case3: return false; default: return true }
        })
    }

    @discardableResult public func prepare(_ command: Components.Schemas.JobCommand, jobID: String) throws -> JournalEntry {
        try ContractValidation.command(command)
        return try prepare(commandID: command.commandId, target: .command(jobID: ContractValidation.identifier(jobID)), body: CanonicalCommandJSON.encode(command))
    }
    @discardableResult public func prepare(_ command: Components.Schemas.CreateJob, memberID: String) throws -> JournalEntry {
        let jobID = try ContractValidation.identifier(command.jobId)
        guard jobID == command.jobId, try ContractValidation.identifier(command.commandId) == command.commandId else { throw CrewFailure.invalidInput }
        try ContractValidation.text(command.title, bytes: 200, nonempty: true)
        try ContractValidation.text(command.text, bytes: 65_536, nonempty: true)
        return try prepare(commandID: command.commandId, target: .createJob(memberID: ContractValidation.identifier(memberID), jobID: jobID), body: CanonicalCommandJSON.encode(command))
    }
    private func prepare(commandID: String, target: JournalTarget, body: Data) throws -> JournalEntry {
        let id = try ContractValidation.identifier(commandID)
        if let previous = entries.first(where: { $0.commandID == id }) {
            guard previous.target == target, previous.exactBody == body else { throw CrewFailure.conflict }
            return previous
        }
        guard entries.count < 100 else { throw CrewFailure.capacity }
        let hash = try digest(Self.receiptPayload(body, target: target))
        try ContractValidation.digest(hash)
        let entry = JournalEntry(commandID: id, target: target, exactBody: body, payloadDigest: hash,
                                 createdAt: Date(), phase: .draft, receipt: nil)
        try replace(entries + [entry])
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
        next[index].phase = .acknowledged; next[index].receipt = receipt
        try replace(next)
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
    private static func validateBody(_ entry: JournalEntry) throws {
        _ = try ContractValidation.identifier(entry.target.jobID)
        switch entry.target {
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
