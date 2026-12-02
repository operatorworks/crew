import Foundation

public protocol JobObserver: Sendable {
    func watch(session: CredentialSession, deviceID: String, jobID: String, after: Int?, onFrame: @escaping @Sendable (Data, String?) async throws -> Void) async throws
}
public struct LiveJobObserver: JobObserver {
    public init() {}
    public func watch(session: CredentialSession, deviceID: String, jobID: String, after: Int?, onFrame: @escaping @Sendable (Data, String?) async throws -> Void) async throws {
        #if canImport(AGUIClient)
        try await JobObservationConnection.watch(session: session, deviceID: deviceID, jobID: jobID, after: after, onFrame: onFrame)
        #else
        throw CrewFailure.unsupportedPlatform
        #endif
    }
}
