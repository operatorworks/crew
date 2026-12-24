import CrewAPI
import Foundation
#if canImport(Security)
import Security
#endif

public struct PendingEnrollment: Codable, Sendable {
    public let bearer: String
    public let request: Components.Schemas.PairDevice
    public init(bearer: String, request: Components.Schemas.PairDevice) { self.bearer = bearer; self.request = request }
}

public struct ActiveEnrollment: Codable, Sendable {
    public let bearer: String
    public let deviceID: String
    public init(bearer: String, deviceID: String) { self.bearer = bearer; self.deviceID = deviceID }
}

public enum StoredEnrollment: Codable, Sendable {
    case pending(PendingEnrollment)
    case active(ActiveEnrollment)

    public var deviceID: String {
        switch self { case .pending(let value): value.request.deviceId; case .active(let value): value.deviceID }
    }
    fileprivate var secret: String {
        switch self { case .pending(let value): value.bearer; case .active(let value): value.bearer }
    }
    public func validate(digest: CommandJournal.Digest = CommandDigest.sha256) throws {
        let id = try ContractValidation.identifier(deviceID)
        guard id == deviceID else { throw CrewFailure.invalidResponse }
        let parts = secret.split(separator: ".", omittingEmptySubsequences: false)
        guard parts.count == 3, parts[0] == "crewd", parts[1] == id else { throw CrewFailure.invalidResponse }
        try EnrollmentSecret.validate(String(parts[2]))
        if case .pending(let value) = self {
            try EnrollmentSecret.validate(value.request.invitation)
            try ContractValidation.text(value.request.name, bytes: 200, nonempty: true)
            try ContractValidation.digest(value.request.bearerDigest)
            guard try digest(Data(secret.utf8)) == value.request.bearerDigest else { throw CrewFailure.invalidResponse }
        }
    }
}

public protocol CrewCredentialVault: Sendable {
    func read(endpoint: CrewEndpoint) async throws -> StoredEnrollment?
    func write(_ enrollment: StoredEnrollment, endpoint: CrewEndpoint) async throws
    func remove(endpoint: CrewEndpoint) async throws
}
struct DeviceAuthorization: Sendable {
    let bearer: String
    let deviceID: String
    fileprivate let epoch: Int
    fileprivate let sessionID: UUID
}

public enum EnrollmentSecret {
    public static func validate(_ secret: String) throws {
        let bytes = Array(secret.utf8)
        let alphabet = Set("ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789_-".utf8)
        let last = Set("AEIMQUYcgkosw048".utf8)
        guard bytes.count == 43, bytes.allSatisfy({ alphabet.contains($0) }),
              let end = bytes.last, last.contains(end) else { throw CrewFailure.invalidInput }
    }
    public static func generate() throws -> String {
        #if canImport(Security)
        var bytes = [UInt8](repeating: 0, count: 32)
        guard SecRandomCopyBytes(kSecRandomDefault, bytes.count, &bytes) == errSecSuccess else { throw CrewFailure.unavailable }
        return Data(bytes).base64EncodedString().replacingOccurrences(of: "+", with: "-")
            .replacingOccurrences(of: "/", with: "_").replacingOccurrences(of: "=", with: "")
        #else
        throw CrewFailure.unsupportedPlatform
        #endif
    }
}

/// One authority per configured server. The vault is the only persistent secret store.
public actor CredentialSession {
    public let endpoint: CrewEndpoint
    private let vault: any CrewCredentialVault
    private let digest: CommandJournal.Digest
    private let secret: @Sendable () throws -> String
    private var epoch = 0
    private var invalidated = false
    private var mutationActive = false
    private let sessionID = UUID()

    public init(endpoint: CrewEndpoint, vault: any CrewCredentialVault,
                digest: @escaping CommandJournal.Digest = CommandDigest.sha256,
                secret: @escaping @Sendable () throws -> String = EnrollmentSecret.generate) {
        self.endpoint = endpoint; self.vault = vault; self.digest = digest; self.secret = secret
    }
    public func enrollment() async throws -> StoredEnrollment? {
        guard !invalidated else { return nil }
        guard !mutationActive else { throw CrewFailure.unavailable }
        let expected = epoch
        let stored: StoredEnrollment?
        do { stored = try await vault.read(endpoint: endpoint) }
        catch { throw CrewFailure.unavailable }
        try current(expected)
        try stored?.validate(digest: digest)
        return stored
    }
    public func bearer() async throws -> String {
        guard case .active(let value) = try await enrollment() else { throw CrewFailure.unauthenticated }
        return value.bearer
    }
    func authorization() async throws -> DeviceAuthorization {
        let expected = epoch
        guard case .active(let value) = try await enrollment() else { throw CrewFailure.unauthenticated }
        try current(expected)
        return .init(bearer: value.bearer, deviceID: value.deviceID, epoch: expected, sessionID: sessionID)
    }
    func validateBinding(_ binding: DeviceAuthorization) async throws {
        let active = try await authorization()
        guard active.sessionID == binding.sessionID, active.epoch == binding.epoch,
              active.deviceID == binding.deviceID, active.bearer == binding.bearer else { throw CrewFailure.conflict }
    }
    @discardableResult func invalidate(ifCurrent authorization: DeviceAuthorization) async -> Bool {
        guard authorization.epoch == epoch, authorization.sessionID == sessionID else { return false }
        await invalidate()
        return true
    }
    public func deviceID() async throws -> String {
        guard case .active(let value) = try await enrollment() else { throw CrewFailure.unauthenticated }
        return value.deviceID
    }

    /// Saves the random bearer and exact redemption request before any network operation.
    public func preparePairing(invitation: String, name: String, platform: Components.Schemas.PairDevice.PlatformPayload) async throws -> Components.Schemas.PairDevice {
        try EnrollmentSecret.validate(invitation)
        try ContractValidation.text(name, bytes: 200, nonempty: true)
        guard !mutationActive else { throw CrewFailure.conflict }
        mutationActive = true
        defer { mutationActive = false }
        var expected = epoch
        if invalidated {
            do { try await vault.remove(endpoint: endpoint) } catch { throw CrewFailure.unavailable }
            guard epoch == expected else { throw CrewFailure.unauthenticated }
        }
        let previous: StoredEnrollment?
        do { previous = try await vault.read(endpoint: endpoint) } catch { throw CrewFailure.unavailable }
        guard epoch == expected else { throw CrewFailure.unauthenticated }
        if let previous {
            try previous.validate(digest: digest)
            guard case .pending(let pending) = previous,
                  pending.request.invitation.utf8.elementsEqual(invitation.utf8),
                  pending.request.name.utf8.elementsEqual(name.utf8), pending.request.platform == platform else { throw CrewFailure.conflict }
            invalidated = false
            return pending.request
        }
        epoch += 1; expected = epoch
        let deviceID = UUID().uuidString.lowercased()
        let secret = try secret()
        try EnrollmentSecret.validate(secret)
        let bearer = "crewd.\(deviceID).\(secret)"
        let request = Components.Schemas.PairDevice(invitation: invitation, deviceId: deviceID,
            bearerDigest: try digest(Data(bearer.utf8)), name: name, platform: platform)
        let value = StoredEnrollment.pending(.init(bearer: bearer, request: request))
        try value.validate(digest: digest)
        try await save(value, expected: expected)
        invalidated = false
        return request
    }

    public func finishPairing(_ device: Components.Schemas.Device) async throws {
        try ContractValidation.device(device)
        guard !mutationActive else { throw CrewFailure.conflict }
        guard !invalidated else { throw CrewFailure.unauthenticated }
        mutationActive = true
        defer { mutationActive = false }
        let expected = epoch
        let previous: StoredEnrollment?
        do { previous = try await vault.read(endpoint: endpoint) } catch { throw CrewFailure.unavailable }
        try current(expected)
        if case .active(let active) = previous {
            guard active.deviceID == device.deviceId, device.revokedAt == nil else { throw CrewFailure.invalidResponse }
            try previous?.validate(digest: digest)
            return
        }
        guard case .pending(let pending) = previous else { throw CrewFailure.invalidResponse }
        try ContractValidation.enrollmentResponse(device, request: pending.request)
        try previous?.validate(digest: digest)
        try await save(.active(.init(bearer: pending.bearer, deviceID: device.deviceId)), expected: expected)
    }

    /// Immediately denies new use, even if the secure-store deletion fails.
    public func invalidate() async {
        epoch += 1; invalidated = true
        try? await vault.remove(endpoint: endpoint)
    }
    private func current(_ expected: Int) throws {
        guard !invalidated, epoch == expected else { throw CrewFailure.unauthenticated }
    }
    private func save(_ value: StoredEnrollment, expected: Int) async throws {
        do { try await vault.write(value, endpoint: endpoint) } catch { throw CrewFailure.unavailable }
        guard epoch == expected else {
            try? await vault.remove(endpoint: endpoint)
            throw CrewFailure.unauthenticated
        }
    }
}
