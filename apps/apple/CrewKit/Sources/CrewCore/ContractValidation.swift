import CrewAPI
import Foundation

public enum ContractValidation {
    public static let maximumSequence = 9_007_199_254_740_991

    public static func identifier(_ text: String) throws -> String {
        guard let value = UUID(uuidString: text) else { throw CrewFailure.invalidResponse }
        let canonical = value.uuidString.lowercased()
        let sentinel = canonical == "00000000-0000-0000-0000-000000000000" || canonical == "ffffffff-ffff-ffff-ffff-ffffffffffff"
        guard sentinel || canonical.range(of: "^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$", options: .regularExpression) != nil else { throw CrewFailure.invalidResponse }
        return canonical
    }
    public static func sequence(_ value: Int) throws {
        guard (0...maximumSequence).contains(value) else { throw CrewFailure.invalidResponse }
    }
    public static func text(_ value: String, bytes: Int, nonempty: Bool = false) throws {
        guard (!nonempty || !value.isEmpty), !value.utf8.contains(0), value.utf8.count <= bytes else { throw CrewFailure.invalidResponse }
    }
    public static func digest(_ value: String) throws {
        guard value.utf8.count == 64, value.utf8.allSatisfy({ (48...57).contains($0) || (97...102).contains($0) }) else { throw CrewFailure.invalidResponse }
    }
    public static func job(_ value: Components.Schemas.Job, jobID: String) throws {
        guard try identifier(value.jobId) == identifier(jobID) else { throw CrewFailure.invalidResponse }
        _ = try identifier(value.memberId); _ = try identifier(value.activeEpisode)
        try sequence(value.revision); try sequence(value.latestEventSequence)
        try text(value.title, bytes: 200)
        if let branch = value.branch { try text(branch, bytes: 256) }
        if let repository = value.repository {
            guard repository.range(of: "^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$", options: .regularExpression) != nil else { throw CrewFailure.invalidResponse }
        }
        if let link = value.pullRequest {
            guard link.utf8.count <= 2048, let url = URL(string: link), url.scheme != nil else { throw CrewFailure.invalidResponse }
        }
        switch value.execution {
        case .case1: break
        case .case2(let running): _ = try identifier(running.operationId); try sequence(running.generation)
        case .case3(let stopping): _ = try identifier(stopping.operationId); try sequence(stopping.generation)
        case .case4(let recovery): _ = try identifier(recovery.operationId)
        }
    }
    public static func snapshot(_ value: Components.Schemas.JobSnapshot, jobID: String) throws {
        guard try identifier(value.job.jobId) == identifier(jobID), value.cursor == value.job.latestEventSequence,
              value.messages.count <= 100, value.activeTools.count <= 24, value.cards.count <= 32 else { throw CrewFailure.invalidResponse }
        try job(value.job, jobID: jobID)
        try sequence(value.cursor); try sequence(value.omittedMessages)
        let projection = try CrewJSON.encoder().encode(Projection(messages: value.messages, tools: value.activeTools, cards: value.cards))
        guard projection.count <= 1_048_576 else { throw CrewFailure.invalidResponse }
        var messageIDs = Set<Data>()
        for message in value.messages {
            try text(message.messageId, bytes: 256, nonempty: true); try text(message.text, bytes: 65_536)
            guard messageIDs.insert(Data(message.messageId.utf8)).inserted else { throw CrewFailure.invalidResponse }
        }
        for tool in value.activeTools {
            _ = try identifier(tool.operationId); try sequence(tool.generation); try sequence(tool.originalBytes)
            try text(tool.name, bytes: 200, nonempty: true); try text(tool.text, bytes: 32_768)
        }
        var cardIDs = Set<String>()
        for card in value.cards {
            let id = try self.card(card)
            guard cardIDs.insert(id).inserted else { throw CrewFailure.invalidResponse }
        }
    }
    @discardableResult public static func card(_ value: Components.Schemas.JobCard) throws -> String {
        switch value {
        case .case1(let question):
            try sequence(question.version); guard question.version > 0 else { throw CrewFailure.invalidResponse }
            _ = try identifier(question.operationId); try text(question.nativeCallId, bytes: 256, nonempty: true)
            try text(question.question, bytes: 4096, nonempty: true)
            return try identifier(question.cardId)
        case .case2(let approval):
            try sequence(approval.version); guard approval.version > 0 else { throw CrewFailure.invalidResponse }
            _ = try identifier(approval.operationId); try digest(approval.scopeDigest)
            try text(approval.nativeCallId, bytes: 256, nonempty: true); try text(approval.title, bytes: 200, nonempty: true)
            try text(approval.detail, bytes: 8192, nonempty: true)
            return try identifier(approval.cardId)
        case .RecoveryCard(let recovery):
            let fields = RecoveryFields(recovery)
            _ = try identifier(fields.operationID); try sequence(fields.revision); try sequence(fields.version)
            guard fields.version > 0, fields.attempts.count <= 24, (1...3).contains(fields.dispositions.count),
                  fields.dispositions.allSatisfy({ RecoveryChoice(rawValue: $0) != nil }),
                  fields.terminationProven || fields.dispositions == [RecoveryChoice.retainUncertaintyAndStop.rawValue] else { throw CrewFailure.invalidResponse }
            for handle in fields.attempts { try text(handle, bytes: 256) }
            try digest(fields.evidenceDigest); try text(fields.partialEffect, bytes: 4096)
            guard (fields.linkedScope?.kind == .runtime) == fields.dispositions.contains(RecoveryChoice.authorizeLinkedOperation.rawValue),
                  (fields.linkedScope?.kind == .publication) == fields.dispositions.contains(RecoveryChoice.authorizeNewPublication.rawValue) else { throw CrewFailure.invalidResponse }
            if let scope = fields.linkedScope {
                guard fields.terminationProven else { throw CrewFailure.invalidResponse }
                _ = try identifier(scope.artifactId); try digest(scope.scopeDigest)
                try text(scope.preview, bytes: 4096); try sequence(scope.originalBytes)
                guard scope.truncated ? scope.preview.utf8.count < scope.originalBytes : scope.preview.utf8.count == scope.originalBytes else { throw CrewFailure.invalidResponse }
            }
            return try identifier(fields.cardID)
        }
    }
    public static func artifact(_ value: Components.Schemas.JobArtifact, jobID: String, artifactID: String) throws {
        func common(id: String, owner: String, content: String, originalBytes: Int, tree: String?) throws {
            guard try identifier(id) == identifier(artifactID), try identifier(owner) == identifier(jobID) else { throw CrewFailure.invalidResponse }
            try text(content, bytes: 1_048_576); try sequence(originalBytes)
            if let tree { try digest(tree) }
        }
        switch value {
        case .case1(let diff):
            try common(id: diff.artifactId, owner: diff.jobId, content: diff.content, originalBytes: diff.originalBytes, tree: diff.treeDigest)
            guard diff.files.count <= 200 else { throw CrewFailure.invalidResponse }
            for file in diff.files { try text(file, bytes: 1024, nonempty: true) }
        case .case2(let test):
            try common(id: test.artifactId, owner: test.jobId, content: test.content, originalBytes: test.originalBytes, tree: test.treeDigest)
            try text(test.name, bytes: 200, nonempty: true)
            if let code = test.exitCode, !(-maximumSequence...maximumSequence).contains(code) { throw CrewFailure.invalidResponse }
            if let duration = test.durationMillis { try sequence(duration) }
        case .case3(let log):
            try common(id: log.artifactId, owner: log.jobId, content: log.content, originalBytes: log.originalBytes, tree: log.treeDigest)
            _ = try identifier(log.operationId)
        case .case4(let summary):
            try common(id: summary.artifactId, owner: summary.jobId, content: summary.content, originalBytes: summary.originalBytes, tree: summary.treeDigest)
        case .case5(let scope):
            try common(id: scope.artifactId, owner: scope.jobId, content: scope.content, originalBytes: scope.originalBytes, tree: scope.treeDigest)
            _ = try identifier(scope.operationId); try digest(scope.scopeDigest); try codingRequest(scope.request)
            guard !scope.truncated, scope.treeDigest == nil, scope.originalBytes == scope.content.utf8.count else { throw CrewFailure.invalidResponse }
        case .case6(let scope):
            try common(id: scope.artifactId, owner: scope.jobId, content: scope.content, originalBytes: scope.originalBytes, tree: scope.treeDigest)
            _ = try identifier(scope.operationId); try digest(scope.scopeDigest); try publicationReview(scope.review, jobID: scope.jobId)
            guard !scope.truncated, scope.treeDigest == nil, scope.originalBytes == scope.content.utf8.count,
                  scope.review.branch == "codex/crew-" + scope.jobId else { throw CrewFailure.invalidResponse }

        }
    }
    public static func codingRequest(_ value: Components.Schemas.CodingToolRequest) throws {
        func path(_ value: String) throws {
            guard !value.isEmpty, value.utf16.count <= 1024, !value.hasPrefix("/"), !value.contains("\\"), !value.utf8.contains(0),
                  value == "." || value.split(separator: "/", omittingEmptySubsequences: false).allSatisfy({ !$0.isEmpty && $0 != "." && $0 != ".." }) else { throw CrewFailure.invalidResponse }
        }
        func repository(_ owner: String, _ name: String) throws {
            for component in [owner, name] {
                guard (1...100).contains(component.utf8.count), component != ".", component != "..",
                      component.range(of: "^[a-z0-9_.-]+$", options: .regularExpression) != nil else { throw CrewFailure.invalidResponse }
            }
        }
        func fileBody(_ value: String) throws { guard value.utf8.count <= 256 * 1024 else { throw CrewFailure.invalidResponse } }
        switch value {
        case .case1(let read):
            try path(read.path)
            guard (0...8 * 1024 * 1024).contains(read.offset ?? 0), (1...16384).contains(read.maxBytes ?? 16384) else { throw CrewFailure.invalidResponse }
        case .case2(let list):
            try path(list.path ?? "."); guard (1...200).contains(list.limit ?? 200) else { throw CrewFailure.invalidResponse }
        case .case3(let search):
            try path(search.path ?? ".")
            guard !search.text.isEmpty, search.text.utf16.count <= 256, (1...100).contains(search.limit ?? 100) else { throw CrewFailure.invalidResponse }
        case .case4(let write):
            try path(write.path); try fileBody(write.text); if let hash = write.expectedDigest { try digest(hash) }
        case .case5(let patch):
            try path(patch.path); try fileBody(patch.oldText); try fileBody(patch.newText); try digest(patch.expectedDigest)
            guard !patch.oldText.isEmpty else { throw CrewFailure.invalidResponse }
        case .case6(let command):
            try path(command.cwd ?? "."); try text(command.command, bytes: 32768, nonempty: true)
            guard (1...600000).contains(command.timeoutMs ?? 600000) else { throw CrewFailure.invalidResponse }
        case .case7(let issue):
            try repository(issue.repository.owner, issue.repository.name)
            guard (1...9_007_199_254_740_991).contains(issue.number) else { throw CrewFailure.invalidResponse }
        case .case9(let checkout):
            _ = try identifier(checkout.fetchOperationId)
        case .case10(let freeze):
            guard freeze.newPaths.count <= 32768, Set(freeze.newPaths.map { Data($0.utf8) }).count == freeze.newPaths.count else { throw CrewFailure.invalidResponse }
            for value in freeze.newPaths { try candidatePath(value) }
        case .case12(let commit):
            _ = try identifier(commit.candidateId)
            try text(commit.message, bytes: 65536, nonempty: true)
            guard (1...32).contains(commit.reportIds.count) else { throw CrewFailure.invalidResponse }
            let reports = try commit.reportIds.map { try identifier($0) }
            guard Set(reports).count == reports.count else { throw CrewFailure.invalidResponse }
        case .case13(let push):
            _ = try identifier(push.commitId)
        case .case14:
            break
        case .case15(let draft):
            _ = try identifier(draft.observationId)
            try text(draft.title, bytes: 256, nonempty: true)
            try text(draft.body, bytes: 60000)
        case .case16(let reply):
            _ = try identifier(reply.observationId)
            try text(reply.body, bytes: 60000)
        case .case11(let qualification):
            _ = try identifier(qualification.candidateId)
            switch qualification.check {
            case .case1(let check):
                try text(check.name, bytes: 200, nonempty: true)
                try text(check.command, bytes: 32768, nonempty: true)
                let cwd = check.cwd ?? "."
                try text(cwd, bytes: 1024, nonempty: true)
                if cwd != "." { try candidatePath(cwd) }
                guard (1...600000).contains(check.timeoutMs ?? 600000) else { throw CrewFailure.invalidResponse }
            case .case2(let check):
                try text(check.name, bytes: 200, nonempty: true)
                try text(check.reason, bytes: 4096, nonempty: true)
            }
        case .case8(let fetch):
            try repository(fetch.repository.owner, fetch.repository.name)
            try text(fetch.branch, bytes: 240, nonempty: true)
            guard fetch.branch.range(of: #"[\p{Cc}\s~^:?*\[\\]"#, options: .regularExpression) == nil,
                  !fetch.branch.contains("\u{FEFF}"), !fetch.branch.hasPrefix("-"), !fetch.branch.contains(".."),
                  !fetch.branch.contains("@{"), fetch.branch != "@",
                  fetch.branch.split(separator: "/", omittingEmptySubsequences: false).allSatisfy({
                      !$0.isEmpty && !$0.hasPrefix(".") && !$0.hasSuffix(".") && !$0.hasSuffix(".lock")
                  }) else { throw CrewFailure.invalidResponse }
        }
    }

    private static func candidatePath(_ value: String) throws {
        try text(value, bytes: 4096, nonempty: true)
        let components = value.split(separator: "/", omittingEmptySubsequences: false)
        guard !value.hasPrefix("/"), !value.contains("\\"), components.count <= 64,
              components.allSatisfy({ !$0.isEmpty && $0 != "." && $0 != ".." && !gitMetadataComponent(String($0)) }) else { throw CrewFailure.invalidResponse }
    }
    private static func gitMetadataComponent(_ value: String) -> Bool {
        let portable = value.replacingOccurrences(of: #"[\u200c-\u200f\u202a-\u202e\u206a-\u206f\ufeff]"#, with: "", options: .regularExpression)
        return portable.range(of: #"^(?:\.git|git~1)[ .]*(?::|$)"#, options: [.regularExpression, .caseInsensitive]) != nil
    }
    public static func member(_ value: Components.Schemas.Member) throws {
        _ = try identifier(value.memberId)
        try text(value.profile, bytes: 128, nonempty: true)
        if let name = value.displayName { try text(name, bytes: 200, nonempty: true) }
        if let summary = value.instructions {
            guard (1...16_384).contains(summary.bytes) else { throw CrewFailure.invalidResponse }
            try digest(summary.digest)
        }
        if let count = value.requestTextBytes, !(16_384...65_536).contains(count) { throw CrewFailure.invalidResponse }
    }
    public static func model(_ value: Components.Schemas.QualifiedModel) throws {
        guard value.engine == .pi
            ? value.provider == .opencodeGo && value.modelId != .qwen4Code
            : value.provider == .sparkLocal && value.modelId == .qwen4Code && value.profileId == "spark-qwen4-code"
        else { throw CrewFailure.invalidResponse }
        try text(value.profileId, bytes: 128, nonempty: true); try digest(value.descriptorDigest)
    }
    public static func agentCreation(_ value: Components.Schemas.CreateMember) throws {
        try canonicalIdentifier(value.requestId)
        guard value.engine == .pi, value.instructionPacks == nil else { throw CrewFailure.invalidInput }
        try text(value.profile, bytes: 128, nonempty: true)
        if let name = value.displayName { try text(name, bytes: 200, nonempty: true) }
        if let instructions = value.instructions {
            try text(instructions, bytes: 16_384, nonempty: true)
            guard instructions.unicodeScalars.allSatisfy({ $0.properties.generalCategory != .control || $0.value == 9 || $0.value == 10 }) else { throw CrewFailure.invalidInput }
        }
    }
    public static func createdAgent(_ value: Components.Schemas.Member, body: Components.Schemas.CreateMember) throws {
        try member(value)
        guard value.engine == .pi, value.profile.utf8.elementsEqual(body.profile.utf8),
              value.displayName.map({ Data($0.utf8) }) == body.displayName.map({ Data($0.utf8) }) else { throw CrewFailure.invalidResponse }
        if let text = body.instructions {
            guard value.instructions?.bytes == text.utf8.count else { throw CrewFailure.invalidResponse }
            if let digest = value.instructions?.digest {
                try self.digest(digest)
                #if canImport(CryptoKit)
                guard try CommandDigest.sha256(Data(text.utf8)) == digest else { throw CrewFailure.invalidResponse }
                #endif
            } else { throw CrewFailure.invalidResponse }
        } else if value.instructions != nil { throw CrewFailure.invalidResponse }
    }
    public static func event(_ event: Components.Schemas.JobEvent, jobID: String) throws {
        guard try identifier(event.jobId) == identifier(jobID) else { throw CrewFailure.invalidResponse }
        try sequence(event.sequence)
        switch event.payload {
        case .case1(let message):
            try text(message.messageId, bytes: 256, nonempty: true); try text(message.text, bytes: 65_536)
            if let command = message.commandId { _ = try identifier(command) }
        case .case2(let state): try job(state.job, jobID: jobID)
        case .case3(let tool): _ = try identifier(tool.operationId); try text(tool.text, bytes: 32_768)
        case .case4(let card): _ = try self.card(card.card)
        case .case5(let closed):
            _ = try identifier(closed.cardId); try sequence(closed.version)
            guard closed.version > 0 else { throw CrewFailure.invalidResponse }
        case .case6(let artifact): _ = try identifier(artifact.artifactId)
        case .case7(let message):
            try text(message.messageId, bytes: 256, nonempty: true); try text(message.text, bytes: 65_536, nonempty: true)
            guard event.provenance == .model else { throw CrewFailure.invalidResponse }
        }
    }
    public static func enrollmentResponse(_ value: Components.Schemas.Device, request: Components.Schemas.PairDevice) throws {
        try device(value)
        guard value.deviceId == request.deviceId, value.platform.rawValue == request.platform.rawValue,
              value.name.utf8.elementsEqual(request.name.utf8), value.revokedAt == nil else { throw CrewFailure.invalidResponse }
    }
    public static func device(_ value: Components.Schemas.Device) throws {
        guard try identifier(value.deviceId) == value.deviceId else { throw CrewFailure.invalidResponse }
        try text(value.name, bytes: 200, nonempty: true)
    }
    public static func receipt(_ value: Components.Schemas.CommandReceipt) throws {
        _ = try identifier(value.jobId); _ = try identifier(value.commandId); _ = try identifier(value.deviceId)
        try sequence(value.admissionSequence); try digest(value.payloadDigest)
        switch value.outcome {
        case .case1: break
        case .case2(let applied): try sequence(applied.eventSequence)
        case .case3(let rejected): try text(rejected.reason, bytes: 128)
        case .case4(let uncertain): _ = try identifier(uncertain.operationId)
        }
    }
    public static func command(_ value: Components.Schemas.JobCommand) throws {
        try canonicalIdentifier(value.commandId)
        switch value.action {
        case .case1(let message): try text(message.text, bytes: 65_536, nonempty: true)
        case .case2: break
        case .case3(let decision):
            try canonicalIdentifier(decision.cardId); try sequence(decision.version)
            guard decision.version > 0 else { throw CrewFailure.invalidInput }
        case .case4(let answer):
            try canonicalIdentifier(answer.cardId); try sequence(answer.version); try text(answer.text, bytes: 65_536, nonempty: true)
            guard answer.version > 0 else { throw CrewFailure.invalidInput }
        case .RecoveryResolution(let resolution):
            switch resolution {
            case .case1(let linked):
                guard linked.acknowledgePossibleDuplication else { throw CrewFailure.invalidInput }
                try canonicalIdentifier(linked.cardId); try canonicalIdentifier(linked.operationId)
                try digest(linked.evidenceDigest); try sequence(linked.jobRevision); try sequence(linked.version)
                guard linked.version > 0 else { throw CrewFailure.invalidInput }
            case .case2(let other):
                try canonicalIdentifier(other.cardId); try canonicalIdentifier(other.operationId)
                try digest(other.evidenceDigest); try sequence(other.jobRevision); try sequence(other.version)
                guard other.version > 0 else { throw CrewFailure.invalidInput }
            case .case3(let publication):
                guard publication.acknowledgePossibleDuplication, publication.version > 0 else { throw CrewFailure.invalidInput }
                try canonicalIdentifier(publication.cardId); try canonicalIdentifier(publication.operationId); try canonicalIdentifier(publication.scopeArtifactId)
                try digest(publication.evidenceDigest); try digest(publication.scopeDigest); try sequence(publication.jobRevision); try sequence(publication.version)
                switch publication.workflowApproval {
                case .case1: break
                case .case2(let approval): try digest(approval.scopeDigest)
                }
            }
        }
    }
    private static func canonicalIdentifier(_ value: String) throws {
        guard try identifier(value) == value else { throw CrewFailure.invalidInput }
    }
    private struct Projection: Encodable {
        let messages: [Components.Schemas.JobMessage]
        let tools: [Components.Schemas.JobTool]
        let cards: [Components.Schemas.JobCard]
        func encode(to encoder: any Encoder) throws {
            var container = encoder.unkeyedContainer()
            try container.encode(messages); try container.encode(tools); try container.encode(cards)
        }
    }
}

public enum RecoveryChoice: String, Codable, CaseIterable, Sendable {
    case adoptVerifiedResult = "adopt_verified_result"
    case retainUncertaintyAndStop = "retain_uncertainty_and_stop"
    case authorizeLinkedOperation = "authorize_linked_operation"
    case authorizeNewPublication = "authorize_new_publication"
}

public struct RecoveryFields: Sendable {
    public let cardID: String
    public let version: Int
    public let revision: Int
    public let operationID: String
    public let evidenceDigest: String
    public let partialEffect: String
    public let attempts: [String]
    public let terminationProven: Bool
    public let dispositions: [String]
    public let linkedScope: RecoveryScopeFields?

    public init(_ card: Components.Schemas.RecoveryCard) {
        switch card {
        case .case1(let value):
            cardID=value.cardId; version=value.version; revision=value.jobRevision; operationID=value.operationId
            evidenceDigest=value.evidenceDigest; partialEffect=value.partialEffect; attempts=value.attemptHandles
            terminationProven=value.terminationProven; dispositions=value.dispositions.map(\.rawValue)
            linkedScope = nil
        case .case2(let value):
            cardID=value.cardId; version=value.version; revision=value.jobRevision; operationID=value.operationId
            evidenceDigest=value.evidenceDigest; partialEffect=value.partialEffect; attempts=value.attemptHandles
            terminationProven=value.terminationProven; dispositions=value.dispositions.map(\.rawValue)
            linkedScope = RecoveryScopeFields(value.linkedScope)
        }
    }
}
