import AGUICore
import CrewAPI
import Foundation

/// Canonical snapshots replace only the live window. Paged history has its own cursor.
public struct JobObservationReducer: Sendable {
    public enum Change: Sendable { case unchanged, snapshot, finished }
    public let jobID: String
    public private(set) var snapshot: Components.Schemas.JobSnapshot?
    public private(set) var history: [Components.Schemas.JobEvent] = []
    public private(set) var historyNext: Int?
    public private(set) var isStale = true
    private var historyWatermark = 0
    private static let maximumHistoryEvents = 1_000
    private static let maximumHistoryBytes = 8 * 1024 * 1024

    public init(jobID: String) throws { self.jobID = try ContractValidation.identifier(jobID) }

    public var watermark: Int? { snapshot?.cursor }

    public var displayedMessages: [Components.Schemas.JobMessage] {
        var result = historyMessages
        for message in snapshot?.messages ?? [] {
            if let index = result.firstIndex(where: { $0.messageId.utf8.elementsEqual(message.messageId.utf8) }) {
                if result[index].phase != .committed || message.phase == .committed { result[index] = message }
            } else { result.append(message) }
        }
        return result
    }

    public mutating func disconnected() { isStale = true }

    /// Select another bounded history window without changing the live observation.
    public mutating func beginHistory(after: Int = 0) throws {
        try ContractValidation.sequence(after)
        history = []
        historyWatermark = after
        historyNext = after
    }

    /// Call only when canonical recovery confirms abandonment, never on network loss.
    public mutating func abandonProvisional() {
        guard var current = snapshot else { return }
        for index in current.messages.indices where current.messages[index].phase == .partial {
            current.messages[index].phase = .abandoned
        }
        snapshot = current
        isStale = true
    }

    public mutating func replace(_ value: Components.Schemas.JobSnapshot, eventID: String? = nil) throws {
        try ContractValidation.snapshot(value, jobID: jobID)
        if let eventID, try cursor(eventID) != value.cursor { throw CrewFailure.invalidResponse }
        if let current = snapshot {
            guard value.cursor >= current.cursor, value.job.revision >= current.job.revision else {
                throw CrewFailure.invalidResponse
            }
        }
        for message in value.messages where message.phase == .committed {
            if let prior = historyMessages.first(where: { $0.messageId.utf8.elementsEqual(message.messageId.utf8) }) {
                guard prior.text.utf8.elementsEqual(message.text.utf8), prior.role == message.role else { throw CrewFailure.invalidResponse }
            }
        }
        snapshot = value
        isStale = false
    }

    /// This adapter accepts complete canonical STATE_SNAPSHOT projections. Raw text/tool
    /// delta framing requires an agreed server contract before it can advance a cursor.
    public mutating func consume(_ data: Data, eventID: String?) throws -> Change {
        guard data.count <= 8 * 1024 * 1024 else { throw CrewFailure.capacity }
        let event: any AGUIEvent
        do { event = try AGUIEventDecoder().decode(data) }
        catch { throw CrewFailure.invalidResponse }
        if let started = event as? RunStartedEvent {
            guard try ContractValidation.identifier(started.threadId) == jobID else { throw CrewFailure.invalidResponse }
            isStale = true
            return .unchanged
        }
        if let messages = event as? MessagesSnapshotEvent {
            guard messages.messages.count <= 100 else { throw CrewFailure.capacity }
            var seen = Set<Data>()
            for message in messages.messages {
                try ContractValidation.text(message.id, bytes: 256, nonempty: true)
                guard seen.insert(Data(message.id.utf8)).inserted else { throw CrewFailure.invalidResponse }
            }
            // JobSnapshot carries phases, truncation and active tools/cards. A generic
            // message snapshot alone cannot replace that canonical projection.
            return .unchanged
        }
        if let state = event as? StateSnapshotEvent {
            let value: Components.Schemas.JobSnapshot
            do { value = try NativeWire.snapshot(state.snapshot, jobID: jobID) }
            catch { throw CrewFailure.invalidResponse }
            try replace(value, eventID: eventID)
            return .snapshot
        }
        if let failure = event as? RunErrorEvent {
            isStale = true
            if failure.code == "CURSOR_EXPIRED" { throw CrewFailure.cursorExpired }
            throw CrewFailure.unavailable
        }
        if let finished = event as? RunFinishedEvent {
            guard try ContractValidation.identifier(finished.threadId) == jobID, snapshot != nil else {
                throw CrewFailure.invalidResponse
            }
            isStale = true
            return .finished
        }
        throw CrewFailure.invalidResponse
    }

    public mutating func appendHistory(_ page: Components.Schemas.JobHistoryResponse, after: Int) throws {
        try ContractValidation.sequence(after)
        guard page.events.count <= 100, after <= historyWatermark else { throw CrewFailure.invalidResponse }
        var merged = history
        var expected = after
        for event in page.events {
            try validate(event)
            guard expected < ContractValidation.maximumSequence, event.sequence == expected + 1 else {
                throw CrewFailure.cursorExpired
            }
            expected = event.sequence
            if let prior = merged.first(where: { $0.sequence == event.sequence }) {
                guard try CrewJSON.encoder().encode(prior) == CrewJSON.encoder().encode(event) else { throw CrewFailure.invalidResponse }
            } else {
                guard event.sequence > historyWatermark else { throw CrewFailure.invalidResponse }
                merged.append(event)
            }
        }
        if let next = page.next {
            try ContractValidation.sequence(next)
            guard !page.events.isEmpty, next == expected else { throw CrewFailure.invalidResponse }
        }
        guard merged.count <= Self.maximumHistoryEvents,
              try CrewJSON.encoder().encode(merged).count <= Self.maximumHistoryBytes else { throw CrewFailure.capacity }
        var messages: [Data: Components.Schemas.JobMessage] = [:]
        for event in merged {
            guard let message = Self.message(event) else { continue }
            if let previous = messages[Data(message.messageId.utf8)], (!previous.text.utf8.elementsEqual(message.text.utf8) || previous.role != message.role) { throw CrewFailure.invalidResponse }
            messages[Data(message.messageId.utf8)] = message
        }
        history = merged
        if let snapshot, expected > snapshot.cursor { isStale = true }
        if expected >= historyWatermark {
            historyWatermark = expected
            historyNext = page.next
        }
    }

    private var historyMessages: [Components.Schemas.JobMessage] {
        var result: [Components.Schemas.JobMessage] = []
        var seen = Set<Data>()
        for event in history {
            if let message = Self.message(event), seen.insert(Data(message.messageId.utf8)).inserted { result.append(message) }
        }
        return result
    }

    private func validate(_ event: Components.Schemas.JobEvent) throws {
        guard try ContractValidation.identifier(event.jobId) == jobID else { throw CrewFailure.invalidResponse }
        try ContractValidation.sequence(event.sequence)
        switch event.payload {
        case .case1(let message):
            try ContractValidation.text(message.messageId, bytes: 256, nonempty: true)
            try ContractValidation.text(message.text, bytes: 65_536)
            if let command = message.commandId { _ = try ContractValidation.identifier(command) }
        case .case2(let state):
            guard try ContractValidation.identifier(state.job.jobId) == jobID else { throw CrewFailure.invalidResponse }
            try ContractValidation.job(state.job, jobID: jobID)
        case .case3(let tool):
            _ = try ContractValidation.identifier(tool.operationId)
            try ContractValidation.text(tool.text, bytes: 32_768)
        case .case4(let card): _ = try ContractValidation.card(card.card)
        case .case5(let closed):
            _ = try ContractValidation.identifier(closed.cardId)
            try ContractValidation.sequence(closed.version)
            guard closed.version > 0 else { throw CrewFailure.invalidResponse }
        case .case6(let artifact): _ = try ContractValidation.identifier(artifact.artifactId)
        }
    }

    private static func message(_ event: Components.Schemas.JobEvent) -> Components.Schemas.JobMessage? {
        guard case .case1(let message) = event.payload else { return nil }
        let role: Components.Schemas.JobMessage.RolePayload
        switch event.provenance {
        case .owner: role = .owner
        case .model: role = .model
        case .tool, .external, .system: role = .system
        }
        return .init(messageId: message.messageId, role: role, text: message.text, phase: .committed, truncated: false)
    }

    private func cursor(_ text: String) throws -> Int {
        guard !text.isEmpty, text.utf8.allSatisfy({ (48...57).contains($0) }),
              let value = Int(text), String(value) == text else { throw CrewFailure.invalidResponse }
        try ContractValidation.sequence(value)
        return value
    }
}
