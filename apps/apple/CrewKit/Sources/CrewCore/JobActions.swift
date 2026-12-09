import CrewAPI
import Foundation

public enum JobControl: String, CaseIterable, Sendable { case interrupt, pause, resume, stop }
public struct OwnerCardIdentity: Equatable, Sendable {
    public let id: String
    public let version: Int
}
public enum JobActions {
    public static func target(_ action: Components.Schemas.JobCommand.ActionPayload) -> OwnerCardIdentity? {
        switch action {
        case .case3(let value): return .init(id: value.cardId.lowercased(), version: value.version)
        case .case4(let value): return .init(id: value.cardId.lowercased(), version: value.version)
        case .RecoveryResolution(let value):
            switch value { case .case1(let item): return .init(id: item.cardId.lowercased(), version: item.version); case .case2(let item): return .init(id: item.cardId.lowercased(), version: item.version); case .case3(let item): return .init(id: item.cardId.lowercased(), version: item.version) }
        default: return nil
        }
    }
    public static func target(_ card: Components.Schemas.JobCard) -> OwnerCardIdentity {
        switch card {
        case .case1(let value): .init(id: value.cardId.lowercased(), version: value.version)
        case .case2(let value): .init(id: value.cardId.lowercased(), version: value.version)
        case .RecoveryCard(let value): .init(id: RecoveryFields(value).cardID.lowercased(), version: RecoveryFields(value).version)
        }
    }
    public static func control(_ control: JobControl) -> Components.Schemas.JobCommand.ActionPayload {
        switch control {
        case .interrupt: .case2(.init(kind: .interrupt))
        case .pause: .case2(.init(kind: .pause))
        case .resume: .case2(.init(kind: .resume))
        case .stop: .case2(.init(kind: .stop))
        }
    }
    public static func enabled(_ control: JobControl, job: Components.Schemas.Job) -> Bool {
        guard job.desired != .stopped, job.work != .merged, job.work != .closedUnmerged else { return false }
        switch control {
        case .stop: return true
        case .pause: return job.desired == .running
        case .interrupt:
            switch job.execution { case .case2, .case3: return true; default: return false }
        case .resume:
            if job.desired == .paused { return true }
            if case .case1(let value) = job.execution { return value.kind == .interrupted || value.kind == .paused }
            return false
        }
    }
    public static func answer(_ card: Components.Schemas.JobCard.Case1Payload, text: String) -> Components.Schemas.JobCommand.ActionPayload {
        .case4(.init(kind: .answer, cardId: card.cardId, version: card.version, text: text))
    }
    public static func decide(_ card: Components.Schemas.JobCard.Case2Payload, approve: Bool) -> Components.Schemas.JobCommand.ActionPayload {
        .case3(.init(kind: .decide, cardId: card.cardId, version: card.version, choice: approve ? .approve : .reject))
    }
    public static func recover(_ card: Components.Schemas.RecoveryCard, choice: RecoveryChoice, acknowledged: Bool) throws -> Components.Schemas.JobCommand.ActionPayload {
        let value = RecoveryFields(card)
        guard choice != .authorizeNewPublication else { throw CrewFailure.invalidInput }
        guard value.dispositions.contains(choice.rawValue) else { throw CrewFailure.conflict }
        if choice == .authorizeLinkedOperation {
            guard value.terminationProven, acknowledged, let scope = value.linkedScope, scope.kind == .runtime else { throw CrewFailure.invalidInput }
            return .RecoveryResolution(.case1(.init(kind: .resolveRecovery, cardId: value.cardID, version: value.version,
                operationId: value.operationID, evidenceDigest: value.evidenceDigest, jobRevision: value.revision,
                disposition: .authorizeLinkedOperation, acknowledgePossibleDuplication: true, scopeArtifactId: scope.artifactId, scopeDigest: scope.scopeDigest)))
        }
        return .RecoveryResolution(.case2(.init(kind: .resolveRecovery, cardId: value.cardID, version: value.version,
            operationId: value.operationID, evidenceDigest: value.evidenceDigest, jobRevision: value.revision,
            disposition: choice == .adoptVerifiedResult ? .adoptVerifiedResult : .retainUncertaintyAndStop,
            acknowledgePossibleDuplication: false)))
    }
    public static func recoverPublication(_ card: Components.Schemas.RecoveryCard, artifact: Components.Schemas.JobArtifact.Case6Payload,
        acknowledged: Bool, approveWorkflows: Bool) throws -> Components.Schemas.JobCommand.ActionPayload {
        let fields = RecoveryFields(card)
        guard fields.terminationProven, acknowledged, fields.dispositions.contains(RecoveryChoice.authorizeNewPublication.rawValue),
              let scope = fields.linkedScope, scope.kind == .publication, scope.artifactId == artifact.artifactId,
              scope.scopeDigest == artifact.scopeDigest, fields.operationID == artifact.operationId else { throw CrewFailure.invalidInput }
        try ContractValidation.artifact(.case6(artifact), jobID: artifact.jobId, artifactID: artifact.artifactId)
        let workflow: Components.Schemas.PublicationRecoveryWorkflowDecision
        switch artifact.review.workflow {
        case .case1:
            guard !approveWorkflows else { throw CrewFailure.invalidInput }
            workflow = .case1(.init(kind: .notRequired))
        case .case2(let approval):
            guard approveWorkflows else { throw CrewFailure.invalidInput }
            workflow = .case2(.init(kind: .approve, scopeDigest: approval.scopeDigest))
        }
        return .RecoveryResolution(.case3(.init(kind: .resolveRecovery, cardId: fields.cardID, version: fields.version,
            operationId: fields.operationID, evidenceDigest: fields.evidenceDigest, jobRevision: fields.revision,
            disposition: .authorizeNewPublication, acknowledgePossibleDuplication: true, scopeArtifactId: scope.artifactId,
            scopeDigest: scope.scopeDigest, workflowApproval: workflow)))
    }
    public static func validate(_ action: Components.Schemas.JobCommand.ActionPayload, snapshot: Components.Schemas.JobSnapshot) throws {
        switch action {
        case .case1, .case2: return
        case .case3(let choice):
            guard snapshot.cards.contains(where: { if case .case2(let card) = $0 { return card.cardId == choice.cardId && card.version == choice.version }; return false }) else { throw CrewFailure.conflict }
        case .case4(let answer):
            guard snapshot.cards.contains(where: { if case .case1(let card) = $0 { return card.cardId == answer.cardId && card.version == answer.version }; return false }) else { throw CrewFailure.conflict }
        case .RecoveryResolution(let resolution):
            let id: String, version: Int, operation: String, digest: String, revision: Int, disposition: String
            let linked: (String, String)?
            switch resolution {
            case .case1(let value):
                guard value.acknowledgePossibleDuplication else { throw CrewFailure.invalidInput }
                id = value.cardId; version = value.version; operation = value.operationId; digest = value.evidenceDigest; revision = value.jobRevision; disposition = value.disposition.rawValue
                linked = (value.scopeArtifactId, value.scopeDigest)
            case .case2(let value):
                id = value.cardId; version = value.version; operation = value.operationId; digest = value.evidenceDigest; revision = value.jobRevision; disposition = value.disposition.rawValue
                linked = nil
            case .case3(let value):
                guard value.acknowledgePossibleDuplication else { throw CrewFailure.invalidInput }
                id = value.cardId; version = value.version; operation = value.operationId; digest = value.evidenceDigest; revision = value.jobRevision; disposition = value.disposition.rawValue
                linked = (value.scopeArtifactId, value.scopeDigest)
            }
            guard revision == snapshot.job.revision, snapshot.cards.contains(where: {
                guard case .RecoveryCard(let card) = $0 else { return false }
                let value = RecoveryFields(card)
                if let linked { guard value.linkedScope?.artifactId == linked.0, value.linkedScope?.scopeDigest == linked.1 else { return false } }
                return value.cardID == id && value.version == version && value.operationID == operation && value.evidenceDigest == digest && value.revision == revision && value.dispositions.contains(disposition)
            }) else { throw CrewFailure.conflict }
        }
    }
}
