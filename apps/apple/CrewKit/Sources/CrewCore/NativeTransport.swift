import Foundation
import HTTPTypes
import OpenAPIRuntime

/// Authentication and resource policy around the official generated client transport.
struct NativeTransport: ClientTransport {
    let endpoint: CrewEndpoint
    let session: CredentialSession
    let underlying: any ClientTransport
    var exactRequestBody: Data?
    var requiredDeviceID: String?
    private static let success: [String: Int] = [
        "createJob": 202, "listJobs": 200, "job": 200, "jobCommand": 202,
        "jobCommandStatus": 200, "jobHistory": 200, "jobArtifact": 200,
        "pairDevice": 201, "createPairing": 201, "listDevices": 200,
        "revokeDevice": 200, "registerPush": 200, "unregisterPush": 200,
        "listImageModels": 200, "uploadImage": 201, "generateImage": 202,
        "listImages": 200, "cancelImage": 200, "deleteImage": 200, "imageStatus": 200, "imageContent": 200,
        "providerSettings": 200, "providerOperation": 200, "saveProvider": 202, "testProvider": 202, "removeProvider": 202,
        "sendHostedTurn": 202, "hostedTurn": 200,
        "listHostedProfiles": 200, "listModels": 200, "createMember": 201, "listMembers": 200,
        "notificationInbox": 200, "markNotificationsRead": 200,
    ]

    func send(_ original: HTTPRequest, body: HTTPBody?, baseURL: URL, operationID: String) async throws -> (HTTPResponse, HTTPBody?) {
        guard endpoint.identity == session.endpoint.identity, let success = Self.success[operationID],
              try CrewEndpoint(baseURL.absoluteString, allowLoopbackFixture: endpoint.allowsLoopbackFixture).identity == endpoint.identity,
              let path = original.path, path.hasPrefix("/v1/"), !path.hasPrefix("//") else { throw CrewFailure.invalidInput }
        try Task.checkCancellation()
        var request = original
        let requestData: Data?
        if let body {
            let encoded: Data
            do { encoded = try await Data(collecting: body, upTo: operationID == "uploadImage" ? 8 * 1024 * 1024 : 1_048_576) }
            catch {
                if Task.isCancelled { throw CancellationError() }
                throw CrewFailure.invalidInput
            }
            let canonical: Data
            if operationID == "uploadImage" {
                guard !encoded.isEmpty, ["image/png", "image/jpeg"].contains(request.headerFields[.contentType] ?? "") else { throw CrewFailure.invalidInput }
                canonical = encoded
            } else { canonical = try CanonicalCommandJSON.normalize(encoded) }
            if let exactRequestBody {
                guard canonical == exactRequestBody else { throw CrewFailure.conflict }
            }
            requestData = exactRequestBody ?? canonical
        } else {
            guard exactRequestBody == nil else { throw CrewFailure.invalidInput }
            requestData = nil
        }
        request.headerFields[.contentLength] = requestData.map { String($0.count) }
        let authorization: DeviceAuthorization?
        if operationID == "pairDevice" { authorization = nil; request.headerFields[.authorization] = nil }
        else {
            let value = try await session.authorization(); authorization = value
            if let requiredDeviceID, value.deviceID != requiredDeviceID { throw CrewFailure.conflict }
            request.headerFields[.authorization] = "Bearer " + value.bearer
        }
        let (response, responseBody): (HTTPResponse, HTTPBody?)
        do {
            (response, responseBody) = try await underlying.send(request, body: requestData.map { HTTPBody($0) }, baseURL: endpoint.url, operationID: operationID)
        } catch is CancellationError { throw CancellationError() }
        catch let failure as CrewFailure { throw failure }
        catch {
            if Task.isCancelled { throw CancellationError() }
            throw CrewFailure.unavailable
        }
        if response.status.code == 401 {
            if let authorization, !(await session.invalidate(ifCurrent: authorization)) { throw CrewFailure.conflict }
            throw CrewFailure.unauthenticated
        }
        guard response.status.code == success else {
            if operationID == "saveProvider", response.status.code == 503, let responseBody,
               let bytes = try? await Data(collecting: responseBody, upTo: 4096),
               let fields = try? JSONDecoder().decode([String: String].self, from: bytes),
               fields["error"] == "provider_configuration_unavailable" { throw CrewFailure.providerConfigurationUnavailable }
            if operationID == "generateImage" || operationID == "uploadImage" {
                guard let responseBody,
                      let bytes = try? await Data(collecting: responseBody, upTo: 4096),
                      let fields = try? JSONDecoder().decode([String: String].self, from: bytes),
                      let code = fields["error"] else { throw CrewFailure.unknownOutcome }
                switch (response.status.code, code) {
                case (429, "capacity"): throw CrewFailure.capacity
                case (409, "selected_model_unavailable"), (400, "invalid_input"), (400, "invalid_settings"),
                     (413, "inputs_too_large"), (413, "request_too_large"), (400, "invalid_image"),
                     (415, "unsupported_media"): throw CrewFailure.invalidInput
                case (404, "not_found"): throw CrewFailure.notFound
                case (410, "expired"): throw CrewFailure.cursorExpired
                default: throw CrewFailure.unknownOutcome
                }
            }
            switch response.status.code {
            case 400, 405, 413: throw CrewFailure.invalidInput
            case 404: throw CrewFailure.notFound
            case 409: throw CrewFailure.conflict
            case 410: throw CrewFailure.cursorExpired
            case 429: throw CrewFailure.capacity
            default: throw CrewFailure.unavailable
            }
        }
        if let authorization { try await session.validateBinding(authorization) }
        let expectedType = operationID == "imageContent" ? "image/png" : "application/json"
        guard response.headerFields[.contentType]?.split(separator: ";").first?.trimmingCharacters(in: .whitespaces).lowercased() == expectedType,
              let responseBody else { throw CrewFailure.invalidResponse }
        let limit = operationID == "jobHistory" ? 40 * 1024 * 1024 : 8 * 1024 * 1024
        if let advertised = response.headerFields[.contentLength] {
            guard let bytes = Int(advertised), bytes >= 0, bytes <= limit else { throw CrewFailure.invalidResponse }
        }
        let data: Data
        do { data = try await Data(collecting: responseBody, upTo: limit) }
        catch is CancellationError { throw CancellationError() }
        catch {
            if Task.isCancelled { throw CancellationError() }
            throw CrewFailure.invalidResponse
        }
        try Task.checkCancellation()
        if let authorization { try await session.validateBinding(authorization) }
        if operationID == "imageContent" {
            guard data.starts(with: [137,80,78,71,13,10,26,10]),
                  response.headerFields[.contentLength].map({ Int($0) == data.count }) ?? true else { throw CrewFailure.invalidResponse }
        } else { try NativeWire.validateResponse(data, operationID: operationID) }
        // Codable cannot distinguish omitted from explicit null in required nullable fields.
        if operationID == "job" {
            let segments = path.split(separator: "?")[0].split(separator: "/")
            guard segments.count == 3 else { throw CrewFailure.invalidResponse }
            _ = try NativeWire.snapshot(data, jobID: String(segments[2]))
        }
        return (response, HTTPBody(data))
    }
}

struct CrewDateTranscoder: DateTranscoder {
    func encode(_ date: Date) throws -> String {
        let formatter = ISO8601DateFormatter()
        formatter.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        return formatter.string(from: date)
    }
    func decode(_ string: String) throws -> Date {
        let data = try JSONEncoder().encode(string)
        return try CrewJSON.decoder().decode(Date.self, from: data)
    }
}
