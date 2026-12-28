import CrewAPI
import Foundation

/// Checks wire-only constraints that the pinned generator does not retain.
public enum NativeWire {
    static func validateResponse(_ data: Data, operationID: String) throws {
        do {
            guard let root = try JSONSerialization.jsonObject(with: data) as? [String: Any] else { throw CrewFailure.invalidResponse }
            switch operationID {
            case "generateImage", "imageStatus", "cancelImage", "deleteImage":
                try require(["evidence", "bytes", "digest", "summary", "thumbnail", "repeatAction"], in: root)
            case "listImages":
                guard let pictures = root["generations"] as? [[String: Any]] else { throw CrewFailure.invalidResponse }
                for picture in pictures { try require(["evidence", "bytes", "digest", "summary", "thumbnail", "repeatAction"], in: picture) }
            case "notificationInbox": try require(["next"], in: root)
            case "pairDevice": try require(["revokedAt"], in: root)
            case "listDevices":
                guard let devices = root["devices"] as? [[String: Any]] else { throw CrewFailure.invalidResponse }
                for device in devices { try require(["revokedAt"], in: device) }
            case "listJobs":
                try require(["next"], in: root)
                guard let jobs = root["jobs"] as? [[String: Any]] else { throw CrewFailure.invalidResponse }
                for job in jobs { try require(["repository", "branch", "pullRequest"], in: job) }
            case "jobHistory":
                try require(["next"], in: root)
                guard let events = root["events"] as? [[String: Any]] else { throw CrewFailure.invalidResponse }
                for event in events {
                    guard let payload = event["payload"] as? [String: Any] else { throw CrewFailure.invalidResponse }
                    if (payload["kind"] as? String) == "message" { try require(["commandId"], in: payload) }
                    if (payload["kind"] as? String) == "state" {
                        guard let job = payload["job"] as? [String: Any] else { throw CrewFailure.invalidResponse }
                        try require(["repository", "branch", "pullRequest"], in: job)
                    }
                    if (payload["kind"] as? String) == "card", let card = payload["card"] as? [String: Any], (card["kind"] as? String) != "recovery" {
                        try require(["expiresAt"], in: card)
                    }
                }
            case "createMember": try member(root)
            case "listMembers":
                try require(["next"], in: root)
                guard let members = root["members"] as? [[String: Any]] else { throw CrewFailure.invalidResponse }
                for value in members { try member(value) }
            case "jobArtifact":
                try require(["treeDigest"], in: root)
                if (root["kind"] as? String) == "test" { try require(["exitCode", "durationMillis"], in: root) }
                if (root["kind"] as? String) == "publication_recovery_scope", let review = root["review"] as? [String: Any],
                   let publication = review["publication"] as? [String: Any], (publication["kind"] as? String) == "push_commit" {
                    try require(["expectedOld"], in: publication)
                }

                if (root["kind"] as? String) == "recovery_scope", let request = root["request"] as? [String: Any], (request["kind"] as? String) == "write" {
                    try require(["expectedDigest"], in: request)
                }
            default: break
            }
        } catch { throw CrewFailure.invalidResponse }
    }
    private static func member(_ object: [String: Any]) throws {
        for key in ["displayName", "requestTextBytes", "subagents", "instructions", "instructionPacks"] {
            if let value = object[key], value is NSNull { throw CrewFailure.invalidResponse }
        }
    }
    private static func require(_ keys: [String], in object: [String: Any]) throws {
        guard keys.allSatisfy({ object.keys.contains($0) }) else { throw CrewFailure.invalidResponse }
    }
    public static func snapshot(_ data: Data, jobID: String) throws -> Components.Schemas.JobSnapshot {
        guard data.count <= 8 * 1024 * 1024 else { throw CrewFailure.capacity }
        do {
            guard let root = try JSONSerialization.jsonObject(with: data) as? [String: Any],
                  let job = root["job"] as? [String: Any],
                  ["repository", "branch", "pullRequest"].allSatisfy({ job.keys.contains($0) }),
                  let cards = root["cards"] as? [[String: Any]] else { throw CrewFailure.invalidResponse }
            guard let messages = root["messages"], let tools = root["activeTools"] else { throw CrewFailure.invalidResponse }
            let projection = try JSONSerialization.data(withJSONObject: [messages, tools, cards], options: [.withoutEscapingSlashes])
            guard let canonical = try? CanonicalCommandJSON.normalize(projection), canonical.count <= 1_048_576 else { throw CrewFailure.invalidResponse }
            for card in cards where (card["kind"] as? String) != "recovery" {
                guard card.keys.contains("expiresAt") else { throw CrewFailure.invalidResponse }
            }
            let value = try CrewJSON.decoder().decode(Components.Schemas.JobSnapshot.self, from: data)
            try ContractValidation.snapshot(value, jobID: jobID)
            return value
        } catch let failure as CrewFailure { throw failure }
        catch { throw CrewFailure.invalidResponse }
    }
}
