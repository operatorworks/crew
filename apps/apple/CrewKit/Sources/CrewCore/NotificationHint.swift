import Foundation

/// An untrusted navigation hint. Authentication and a current snapshot are
/// required before it can select a job; it never represents an owner command.
public struct NotificationHint: Equatable, Sendable {
    public let version: Int
    public let serverId: String
    public let deviceId: String
    public let jobId: String
    public let notificationId: String
    private struct Wire: Decodable {
        let version: Int
        let serverId: String
        let deviceId: String
        let jobId: String
        let notificationId: String
    }

    public init(data: Data) throws {
        guard data.count <= 1_024 else { throw CrewFailure.invalidInput }
        do {
            let value = try CrewJSON.decoder().decode(Wire.self, from: data)
            guard value.version == 1,
                  let object = try JSONSerialization.jsonObject(with: data) as? [String: Any],
                  Set(object.keys) == Set(["version", "serverId", "deviceId", "jobId", "notificationId"]) else { throw CrewFailure.invalidInput }
            for id in [value.serverId, value.deviceId, value.jobId, value.notificationId] {
                guard try ContractValidation.identifier(id) == id else { throw CrewFailure.invalidInput }
            }
            version = value.version; serverId = value.serverId; deviceId = value.deviceId
            jobId = value.jobId; notificationId = value.notificationId
        } catch { throw CrewFailure.invalidInput }
    }
}
