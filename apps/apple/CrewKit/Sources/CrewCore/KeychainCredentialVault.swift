#if canImport(Security)
import Foundation
import Security

/// No synchronizing, file, defaults, or in-memory persistence fallback.
public actor KeychainCredentialVault: CrewCredentialVault {
    private let service: String
    public init(service: String = "com.birbcrew.Crew.device") { self.service = service }
    private func query(_ endpoint: CrewEndpoint) -> [String: Any] {
        [kSecClass as String: kSecClassGenericPassword,
         kSecAttrService as String: service,
         kSecAttrAccount as String: endpoint.identity,
         kSecAttrSynchronizable as String: false,
         kSecUseDataProtectionKeychain as String: true]
    }
    public func read(endpoint: CrewEndpoint) throws -> StoredEnrollment? {
        var query = query(endpoint)
        query[kSecReturnData as String] = true
        query[kSecMatchLimit as String] = kSecMatchLimitOne
        var result: CFTypeRef?
        let status = SecItemCopyMatching(query as CFDictionary, &result)
        if status == errSecItemNotFound { return nil }
        guard status == errSecSuccess, let data = result as? Data, data.count <= 4096 else { throw CrewFailure.unavailable }
        do { return try CrewJSON.decoder().decode(StoredEnrollment.self, from: data) }
        catch { throw CrewFailure.invalidResponse }
    }
    public func write(_ enrollment: StoredEnrollment, endpoint: CrewEndpoint) throws {
        try enrollment.validate()
        let data = try CrewJSON.encoder().encode(enrollment)
        guard data.count <= 4096 else { throw CrewFailure.invalidInput }
        let attributes: [String: Any] = [kSecValueData as String: data,
            kSecAttrAccessible as String: kSecAttrAccessibleWhenUnlockedThisDeviceOnly,
            kSecAttrSynchronizable as String: false]
        let existing = query(endpoint)
        let status = SecItemUpdate(existing as CFDictionary, attributes as CFDictionary)
        if status == errSecSuccess { return }
        guard status == errSecItemNotFound else { throw CrewFailure.unavailable }
        let addition = existing.merging(attributes) { _, value in value }
        guard SecItemAdd(addition as CFDictionary, nil) == errSecSuccess else { throw CrewFailure.unavailable }
    }
    public func remove(endpoint: CrewEndpoint) throws {
        let status = SecItemDelete(query(endpoint) as CFDictionary)
        guard status == errSecSuccess || status == errSecItemNotFound else { throw CrewFailure.unavailable }
    }
}
#endif
