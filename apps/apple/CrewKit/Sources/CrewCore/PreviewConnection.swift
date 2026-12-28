#if DEBUG
import CrewAPI
import Foundation
import HTTPTypes
import OpenAPIRuntime

/// Explicit preview construction only. A failed live connection never calls this factory.
@MainActor public enum PreviewConnection {
    public static func make(data: Data, scenario: String, directory: URL, hash: @escaping CommandJournal.Digest = CommandDigest.sha256) throws -> CrewWorkspace {
        let archive = try PreviewArchive(data: data, scenario: scenario)
        let http = PreviewHTTP(archive: archive)
        return CrewWorkspace(vault: PreviewVault(deviceID: archive.deviceID), directory: directory, transport: http,
            observer: PreviewObserver(archive: archive), hash: hash)
    }
}
private struct PreviewArchive: Sendable {
    let deviceID: String
    let responses: [String: Data]
    let frame: Data
    let cursor: String
    let history: [Data]
    let artifacts: [String: Data]
    init(data: Data, scenario: String) throws {
        guard let root = try JSONSerialization.jsonObject(with: data) as? [String: Any],
              let scenarios = root["snapshots"] as? [[String: Any]],
              let selected = scenarios.first(where: { ($0["name"] as? String) == scenario }),
              let snapshot = selected["value"] as? [String: Any], let job = snapshot["job"] as? [String: Any],
              let ids = root["ids"] as? [String: String], let deviceID = ids["device"], let memberID = ids["member"], let jobID = ids["job"] else { throw CrewFailure.invalidInput }
        let snapshotData = try JSONSerialization.data(withJSONObject: snapshot)
        let validated = try NativeWire.snapshot(snapshotData, jobID: jobID)
        self.deviceID = try ContractValidation.identifier(deviceID)
        cursor = String(validated.cursor)
        frame = try JSONSerialization.data(withJSONObject: ["type": "STATE_SNAPSHOT", "snapshot": snapshot])
        let profile = "go-" + String(repeating: "d", count: 64)
        let timestamp = "2026-12-01T12:00:00.000Z"
        var output: [String: Data] = ["job": snapshotData]
        output["listJobs"] = try JSONSerialization.data(withJSONObject: ["jobs": [job], "next": NSNull()])
        output["listMembers"] = try JSONSerialization.data(withJSONObject: ["apiVersion": "1", "members": [["memberId": memberID, "displayName": "Fixture agent", "launchMode": "coding", "engine": "pi", "profile": profile]], "next": NSNull()])
        output["listDevices"] = try JSONSerialization.data(withJSONObject: ["devices": [["deviceId": deviceID, "name": "Preview device", "platform": "ios", "createdAt": timestamp, "lastSeenAt": timestamp, "revokedAt": NSNull()]]])
        let families = ["Fable", "Opus", "Sonnet", "Haiku"].map { ["label": $0, "launchMode": "hosted", "engine": "claude", "profile": "fixture-" + $0.lowercased()] }
        output["listImageModels"] = try JSONSerialization.data(withJSONObject: ["models": ["a","b"].map {
            ["profile": "image-" + String(repeating: $0, count: 64), "label": "Fixture image", "state": "ready", "reason": NSNull(), "actions": [:]] as [String: Any]
        }])
        output["listModels"] = try JSONSerialization.data(withJSONObject: ["creationChoices": families, "models": [["profileId": profile, "engine": "pi", "provider": "opencode-go", "modelId": "glm-5.3", "descriptorDigest": String(repeating: "b", count: 64), "protocol": "openai-completions", "readiness": "ready", "checkedAt": timestamp]]])
        output["jobHistory"] = Data("{\"events\":[],\"next\":null}".utf8)
        if let notifications = root["notifications"] { output["notificationInbox"] = try JSONSerialization.data(withJSONObject: notifications) }
        var files: [String: Data] = [:]
        for artifact in root["artifacts"] as? [[String: Any]] ?? [] {
            guard let id = artifact["artifactId"] as? String else { throw CrewFailure.invalidInput }
            files[id] = try JSONSerialization.data(withJSONObject: artifact)
        }
        artifacts = files
        let artifactIDs = files.keys.sorted()
        history = try (1...40).map { sequence in
            let payload: [String: Any], provenance: String
            if sequence == 3 || sequence == 4, artifactIDs.count == 2 {
                payload = ["kind": "artifact", "artifactId": artifactIDs[sequence - 3]]; provenance = "tool"
            } else if sequence == 1, let owner = validated.messages.first(where: { $0.role == .owner }) {
                payload = ["kind": "message", "messageId": owner.messageId, "commandId": owner.messageId, "text": owner.text]; provenance = "owner"
            } else {
                payload = ["kind": "message", "messageId": "preview-\(sequence)", "commandId": NSNull(), "text": "Preview progress \(sequence)"]; provenance = "model"
            }
            return try JSONSerialization.data(withJSONObject: ["jobId": jobID, "sequence": sequence, "provenance": provenance, "at": timestamp, "payload": payload])
        }
        responses = output
    }
}
private actor PreviewVault: CrewCredentialVault {
    private var value: StoredEnrollment?
    init(deviceID: String) { value = .active(.init(bearer: "crewd.\(deviceID)." + String(repeating: "A", count: 43), deviceID: deviceID)) }
    func read(endpoint: CrewEndpoint) -> StoredEnrollment? { endpoint.identity == "https://crew.example" ? value : nil }
    func write(_ enrollment: StoredEnrollment, endpoint: CrewEndpoint) { value = enrollment }
    func remove(endpoint: CrewEndpoint) { value = nil }
}
private actor PreviewHTTP: ClientTransport {
    let archive: PreviewArchive
    init(archive: PreviewArchive) { self.archive = archive }
    func send(_ request: HTTPRequest, body: HTTPBody?, baseURL: URL, operationID: String) async throws -> (HTTPResponse, HTTPBody?) {
        let status: Int, data: Data
        if operationID == "jobHistory" {
            let query = URLComponents(string: "https://crew.example" + (request.path ?? ""))?.queryItems ?? []
            let after = Int(query.first(where: { $0.name == "after" })?.value ?? "0") ?? 0
            let limit = Int(query.first(where: { $0.name == "limit" })?.value ?? "20") ?? 20
            guard (0...40).contains(after), (1...100).contains(limit) else { throw CrewFailure.invalidInput }
            let end = min(40, after + limit)
            var page = Data("{\"events\":[".utf8)
            for (offset, event) in archive.history[after..<end].enumerated() {
                if offset > 0 { page.append(44) }; page.append(event)
            }
            page.append(Data(("],\"next\":" + (end < 40 ? String(end) : "null") + "}").utf8))
            status = 200; data = page
        } else if operationID == "markNotificationsRead", let body {
            status = 200; data = try await Data(collecting: body, upTo: 1_024)
        } else if operationID == "jobArtifact", let id = request.path?.split(separator: "/").last, let artifact = archive.artifacts[String(id)] {
            status = 200; data = artifact
        } else if let response = archive.responses[operationID] { status = 200; data = response }
        else if operationID == "jobCommandStatus" { status = 404; data = Data("{}".utf8) }
        else { status = 503; data = Data("{}".utf8) }
        return (.init(status: .init(code: status), headerFields: [.contentType: "application/json"]), HTTPBody(data))
    }
}
private struct PreviewObserver: JobObserver {
    let archive: PreviewArchive
    func watch(session: CredentialSession, deviceID: String, jobID: String, after: Int?, onFrame: @escaping @Sendable (Data, String?) async throws -> Void) async throws {
        try await onFrame(archive.frame, archive.cursor)
        try await Task.sleep(for: .seconds(86_400))
    }
}
#endif
