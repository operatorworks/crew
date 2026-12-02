import CrewAPI
import Foundation

/// Checks wire-only constraints that the pinned generator does not retain.
public enum NativeWire {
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
