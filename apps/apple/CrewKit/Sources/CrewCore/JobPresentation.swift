import AgentPresentation
import CrewAPI
import Foundation

public enum JobPresentation {
    public static func watchRepair(_ watch: Components.Schemas.JobWatchStatus) -> String {
        switch watch.lifecycle {
        case .stopped: return "PR observation stopped"
        case .merged: return "Pull request merged"
        case .closedUnmerged: return "Pull request closed"
        case .open: break
        }
        switch watch.repair {
        case .case1: return "Watching pull request"
        case .case2: return "Waiting for a fresh PR check"
        case .case3(let repair):
            switch repair.phase {
            case .queued: return "Repair queued"
            case .running: return repair.origin == .owner ? "Working on your repair batch" : "Repairing PR feedback"
            case .stopping: return "Finishing repair cleanup"
            }
        case .case4: return "Waiting to retry repair"
        case .case5: return "Waiting for repair budget"
        case .case6: return "Recovery required"
        }
    }
    public static func watchOutcome(_ watch: Components.Schemas.JobWatchStatus) -> String? {
        switch watch.lastRepairOutcome {
        case .completed: "Previous repair batch finished."
        case .timedOut: "Previous repair reached its time limit."
        case .tokenLimit: "Previous repair reached its model allowance."
        case .toolLimit: "Previous repair reached its tool limit."
        case .cancelled: "Previous repair batch was cancelled."
        case .recoveryRequired: "Previous repair stopped for recovery."
        case nil: nil
        }
    }
    public static func watchReadFailure(_ watch: Components.Schemas.JobWatchStatus) -> String? {
        switch watch.readFailure {
        case .unavailable: "PR checks are temporarily unavailable."
        case .rateLimited: "GitHub asked us to wait before checking again."
        case .invalidResponse: "The latest PR check could not be read."
        case .authorizationChanged: "Repository access changed. PR checks need attention."
        case .responseTooLarge: "The latest PR response exceeded its reading limit."
        case nil: nil
        }
    }
    public static func execution(_ job: Components.Schemas.Job) -> String {
        switch job.execution {
        case .case1(let state):
            switch state.kind {
            case .idle: return job.desired == .stopped ? "Stop requested" : "Ready"
            case .waitingCapacity: return job.desired == .stopped ? "Stop requested" : "Waiting for capacity"
            case .paused: return job.desired == .running ? "Resume requested" : "Paused"
            case .interrupted: return "Interrupted"
            case .stopped: return "Stopped"
            }
        case .case2:
            switch job.desired { case .paused: return "Pause requested"; case .stopped: return "Stop requested"; case .running: return "Working" }
        case .case3: return "Stopping"
        case .case4: return "Recovery required"
        }
    }
    public static func work(_ job: Components.Schemas.Job) -> String {
        switch job.work {
        case .implementing: "Implementing"
        case .waitingOwner: "Waiting for you"
        case .watchingPr: "Watching pull request"
        case .merged: "Pull request merged"
        case .closedUnmerged: "Pull request closed"
        case .blocked: "Blocked"
        }
    }
    public static func status(_ observation: JobObservationReducer) -> AgentConversationStatus {
        .init(connection: observation.isStale ? .disconnected : .connected, run: .idle,
              transcript: observation.isStale ? .stale : .live,
              omittedMessageCount: observation.snapshot?.omittedMessages ?? 0)
    }
    public static func transcript(_ message: Components.Schemas.JobMessage) -> AgentTranscriptMessage? {
        switch message.role {
        case .owner: .init(id: message.messageId, role: .user, text: message.text)
        case .model: .init(id: message.messageId, role: .assistant, text: message.text)
        case .system: nil
        }
    }
    public static func request(_ entry: JournalEntry) -> String {
        switch entry.phase {
        case .draft: return "Unsent"
        case .dispatchedUnknown: return "Outcome unknown"
        case .acknowledged:
            if entry.member != nil { return "Agent created" }
            switch entry.receipt?.outcome {
            case .case1: return "Sent · awaiting application"
            case .case2: return "Applied"
            case .case3: return "Not applied"
            case .case4: return "Needs recovery"
            case nil: return "Awaiting confirmation"
            }
        }
    }
    public static func failure(_ error: any Error) -> String {
        guard let error = error as? CrewFailure else { return "Unable to complete this action. Try again when connected." }
        switch error {
        case .providerConfigurationUnavailable: return "The server needs its provider credential configuration before it can save a key."
        case .invalidEndpoint: return "Enter your server's HTTPS address."
        case .invalidInput: return "Check your message or settings before trying again."
        case .invalidResponse: return "The server returned an unreadable response. Refresh to reconnect."
        case .unsupportedPlatform: return "This connection requires an Apple device."
        case .unauthenticated: return "This device is no longer connected. Pair it again to continue."
        case .unavailable: return "The server is unavailable. Your saved requests have been kept."
        case .unknownOutcome: return "The reply was lost. Check its status or retry the saved request."
        case .invitationOutcomeUnknown: return "An invitation may have been created, but its reply was lost. Wait ten minutes or explicitly create another."
        case .conflict: return "The state changed. Refresh before trying again."
        case .capacity: return "The server is busy. Try again later."
        case .notFound: return "This item or action is unavailable on your server."
        case .cursorExpired: return "Live history expired. Refresh to get the latest state."
        }
    }
}

extension JobPresentation {
    public static func fileText(_ text: String) -> String {
        guard text.unicodeScalars.contains(where: { scalar in
            (scalar.value < 0x20 && ![0x09, 0x0a, 0x0d].contains(scalar.value)) ||
            (0x7f...0x9f).contains(scalar.value) || (0x202a...0x202e).contains(scalar.value) || (0x2066...0x2069).contains(scalar.value)
        }) else { return text }
        var escaped = "\""
        for scalar in text.unicodeScalars {
            switch scalar.value {
            case 0x22: escaped += "\\\""
            case 0x5c: escaped += "\\\\"
            case 0..<0x20, 0x7f...0x9f, 0x202a...0x202e, 0x2066...0x2069: escaped += String(format: "\\u%04x", scalar.value)
            default: escaped.unicodeScalars.append(scalar)
            }
        }
        return "Text with control characters shown as escapes:\n" + escaped + "\""
    }

    public static func requestTitle(_ entry: JournalEntry) -> String {
        switch entry.target {
        case .createAgent: return "Create agent"
        case .createJob: return "Create job"
        case .command:
            guard let body = try? CrewJSON.decoder().decode(Components.Schemas.JobCommand.self, from: entry.exactBody) else { return "Saved request" }
            switch body.action {
            case .case1: return "Message"
            case .case2(let value): return value.kind.rawValue.capitalized
            case .case3: return "Approval decision"
            case .case4: return "Answer"
            case .RecoveryResolution: return "Recovery decision"
            }
        }
    }
    public static func requestText(_ entry: JournalEntry) -> String? {
        if case .createJob = entry.target { return try? CrewJSON.decoder().decode(Components.Schemas.CreateJob.self, from: entry.exactBody).text }
        guard case .command = entry.target, let body = try? CrewJSON.decoder().decode(Components.Schemas.JobCommand.self, from: entry.exactBody) else { return nil }
        switch body.action { case .case1(let value): return value.text; case .case4(let value): return value.text; default: return nil }
    }
}
