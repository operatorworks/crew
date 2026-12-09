#if os(macOS)
import Foundation
import Security
import Testing
@testable import CrewCore

@Test(.enabled(if: ProcessInfo.processInfo.environment["CREW_TEST_DATA_PROTECTION_KEYCHAIN"] == "1",
               "Requires an Apple test host with access to its data-protection Keychain"))
func liveKeychainUsesDeviceOnlyEnrollmentAndRemovesOnlyItsOwnRecord() async throws {
    let service = "com.birbcrew.Crew.test.\(UUID().uuidString.lowercased())"
    let endpoint = try CrewEndpoint("https://keychain-fixture.invalid")
    let otherEndpoint = try CrewEndpoint("https://other-keychain-fixture.invalid")
    let vault = KeychainCredentialVault(service: service)
    let deviceID = UUID().uuidString.lowercased()
    let query: [String: Any] = [
        kSecClass as String: kSecClassGenericPassword,
        kSecAttrService as String: service,
        kSecAttrAccount as String: endpoint.identity,
        kSecUseDataProtectionKeychain as String: true,
    ]
    var cleanup = query
    cleanup[kSecAttrSynchronizable as String] = kSecAttrSynchronizableAny
    var otherCleanup = cleanup
    otherCleanup[kSecAttrAccount as String] = otherEndpoint.identity
    defer {
        SecItemDelete(cleanup as CFDictionary)
        SecItemDelete(otherCleanup as CFDictionary)
    }
    let otherID = UUID().uuidString.lowercased()
    try await vault.write(.active(.init(bearer: "crewd.\(otherID)." + String(repeating: "A", count: 43),
                                        deviceID: otherID)), endpoint: otherEndpoint)

    #expect(try await vault.read(endpoint: endpoint) == nil)
    for suffix in ["A", "E"] {
        let bearer = "crewd.\(deviceID)." + String(repeating: suffix, count: 43)
        try await vault.write(.active(.init(bearer: bearer, deviceID: deviceID)), endpoint: endpoint)
        let value = try await vault.read(endpoint: endpoint)
        guard case .active(let enrollment) = value else {
            Issue.record("The enrollment did not round-trip through Keychain")
            return
        }
        #expect(enrollment.deviceID == deviceID)
        #expect(enrollment.bearer == bearer)
    }

    var attributesQuery = query
    attributesQuery[kSecAttrSynchronizable as String] = false
    attributesQuery[kSecReturnAttributes as String] = true
    var response: CFTypeRef?
    let status = SecItemCopyMatching(attributesQuery as CFDictionary, &response)
    try #require(status == errSecSuccess)
    let attributes = try #require(response as? [String: Any])
    #expect(attributes[kSecAttrAccessible as String] as? String == kSecAttrAccessibleWhenUnlockedThisDeviceOnly as String)

    try await vault.remove(endpoint: endpoint)
    try await vault.remove(endpoint: endpoint)
    #expect(try await vault.read(endpoint: endpoint) == nil)
    #expect(SecItemCopyMatching(cleanup as CFDictionary, nil) == errSecItemNotFound)
    #expect(try await vault.read(endpoint: otherEndpoint)?.deviceID == otherID)
    try await vault.remove(endpoint: otherEndpoint)
}
#endif
