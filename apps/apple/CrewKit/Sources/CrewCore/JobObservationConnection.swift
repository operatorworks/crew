#if canImport(AGUIClient)
import AGUIClient
import AGUICore
import CrewAPI
import Foundation

public enum JobObservationConnection {
    public static func watch(
        session: CredentialSession,
        deviceID: String,
        jobID: String,
        after: Int?,
        onFrame: @escaping @Sendable (Data, String?) async throws -> Void
    ) async throws {
        try Task.checkCancellation()
        let jobID = try ContractValidation.identifier(jobID)
        if let after { try ContractValidation.sequence(after) }
        var authorization: DeviceAuthorization?
        do {
            let endpoint = session.endpoint
            let input = Components.Schemas.ObservationInput(
                threadId: jobID,
                runId: UUID().uuidString.lowercased(),
                messages: [],
                tools: [],
                context: []
            )
            var request = URLRequest(url: endpoint.url.appending(path: "v1/jobs/\(jobID)/events"))
            request.httpMethod = "POST"
            request.timeoutInterval = 600
            let credential = try await session.authorization(); authorization = credential
            guard credential.deviceID == deviceID else { throw CrewFailure.conflict }
            request.setValue("Bearer " + credential.bearer, forHTTPHeaderField: "Authorization")
            request.setValue("application/json", forHTTPHeaderField: "Content-Type")
            request.setValue("text/event-stream", forHTTPHeaderField: "Accept")
            if let after { request.setValue(String(after), forHTTPHeaderField: "Last-Event-ID") }
            request.httpBody = try CrewJSON.encoder().encode(input)

            let configuration = URLSessionConfiguration.ephemeral
            configuration.httpShouldSetCookies = false
            configuration.httpCookieStorage = nil
            configuration.urlCredentialStorage = nil
            configuration.urlCache = nil
            configuration.requestCachePolicy = .reloadIgnoringLocalCacheData
            configuration.timeoutIntervalForRequest = 600
            configuration.timeoutIntervalForResource = 7 * 24 * 3600
            let client = BoundedSSEClient(configuration: configuration)
            let connection = JobObservationResponse(try await client.open(
                request,
                maximumFrameBytes: 8 * 1024 * 1024,
                maximumQueuedBytes: 16 * 1024 * 1024
            ))
            defer { connection.cancel() }
            try await withTaskCancellationHandler {
                let decoder = AGUIEventDecoder()
                for try await frame in connection.response.events {
                    try Task.checkCancellation()
                    guard frame.event == "message" else { throw CrewFailure.invalidResponse }
                    if let id = frame.id {
                        guard !id.isEmpty, id.utf8.allSatisfy({ (48...57).contains($0) }),
                              let sequence = Int(id), String(sequence) == id else { throw CrewFailure.invalidResponse }
                        try ContractValidation.sequence(sequence)
                    }
                    let data = Data(frame.data.utf8)
                    let event = try decoder.decode(data)
                    if let failure = event as? RunErrorEvent {
                        if failure.code == "CURSOR_EXPIRED" { throw CrewFailure.cursorExpired }
                        throw CrewFailure.unavailable
                    }
                    try await onFrame(data, frame.id)
                    if event is RunFinishedEvent { return }
                }
                try Task.checkCancellation()
                throw CrewFailure.unavailable
            } onCancel: {
                connection.cancel()
            }
        } catch is CancellationError {
            throw CancellationError()
        } catch let failure as CrewFailure {
            if Task.isCancelled { throw CancellationError() }
            throw failure
        } catch let failure as ClientError {
            if Task.isCancelled { throw CancellationError() }
            switch failure {
            case .httpError(statusCode: 401):
                if let authorization, !(await session.invalidate(ifCurrent: authorization)) { throw CrewFailure.conflict }
                throw CrewFailure.unauthenticated
            case .httpError(statusCode: 410): throw CrewFailure.cursorExpired
            case .cancelled: throw CancellationError()
            default: throw CrewFailure.unavailable
            }
        } catch {
            if Task.isCancelled { throw CancellationError() }
            throw CrewFailure.unavailable
        }
    }
}

// The pinned response value is not Sendable. It contains a single-consumer stream and
// a private connection whose synchronous cancel() is lock-protected. Only cancel()
// crosses to the task cancellation handler; the stream stays in the operation task.
private final class JobObservationResponse: @unchecked Sendable {
    let response: SSEWatchResponse

    init(_ response: SSEWatchResponse) { self.response = response }

    func cancel() { response.cancel() }
}
#endif
