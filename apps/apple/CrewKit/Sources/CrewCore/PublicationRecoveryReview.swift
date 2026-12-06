import CrewAPI
import Foundation

extension ContractValidation {
    public static func publicationReview(_ value: Components.Schemas.PublicationRecoveryReview, jobID: String) throws {
        func sha(_ value: String) throws {
            guard value.range(of: "^(?:[a-f0-9]{40}|[a-f0-9]{64})$", options: .regularExpression) != nil else { throw CrewFailure.invalidResponse }
        }
        func branch(_ value: String) throws {
            try text(value, bytes: 240, nonempty: true)
            guard value.range(of: #"[\p{Cc}\s~^:?*\[\\]"#, options: .regularExpression) == nil,
                  !value.contains("\u{FEFF}"), !value.hasPrefix("-"), !value.contains(".."), !value.contains("@{"), value != "@",
                  value.split(separator: "/", omittingEmptySubsequences: false).allSatisfy({ !$0.isEmpty && !$0.hasPrefix(".") && !$0.hasSuffix(".") && !$0.hasSuffix(".lock") }) else { throw CrewFailure.invalidResponse }
        }
        _ = try identifier(value.newOperationId); _ = try identifier(jobID)
        guard value.version == 1, value.branch == "codex/crew-" + jobID, (1...32).contains(value.tests.count) else { throw CrewFailure.invalidResponse }
        for component in [value.repository.owner, value.repository.name] {
            guard (1...100).contains(component.utf8.count), component != ".", component != "..",
                  component.range(of: "^[a-z0-9_.-]+$", options: .regularExpression) != nil else { throw CrewFailure.invalidResponse }
        }
        try branch(value.branch); try branch(value.base); try sha(value.commit); try text(value.commitMessage, bytes: 65536, nonempty: true)
        var reports = Set<String>()
        for test in value.tests {
            let reportID: String, name: String
            switch test {
            case .case1(let test): reportID = test.reportId; name = test.name
            case .case2(let test): reportID = test.reportId; name = test.name; try text(test.reason, bytes: 4096, nonempty: true)
            }
            guard try reports.insert(identifier(reportID)).inserted else { throw CrewFailure.invalidResponse }
            try text(name, bytes: 200, nonempty: true)
        }
        switch value.workflow {
        case .case1: break
        case .case2(let workflow):
            guard case .case1 = value.publication, workflow.target == value.commit, workflow.comparisonBase.utf8.count == value.commit.utf8.count else { throw CrewFailure.invalidResponse }
            try digest(workflow.scopeDigest); try sha(workflow.target); try sha(workflow.comparisonBase)
        }
        let marker = "\n\n<!-- crew-job:\(jobID) crew-operation:\(value.newOperationId) -->"
        switch value.publication {
        case .case1(let push):
            try sha(push.target); guard push.target == value.commit else { throw CrewFailure.invalidResponse }
            if let previous = push.expectedOld { try sha(previous); guard previous.utf8.count == push.target.utf8.count else { throw CrewFailure.invalidResponse } }
        case .case2(let draft):
            try sequence(draft.principalId); guard draft.principalId > 0 else { throw CrewFailure.invalidResponse }
            try text(draft.principalLogin, bytes: 256, nonempty: true); try text(draft.title, bytes: 256, nonempty: true); try text(draft.postedBody, bytes: 60512)
            guard draft.postedBody.hasSuffix(marker) else { throw CrewFailure.invalidResponse }
        case .case3(let reply):
            try sequence(reply.principalId); try sequence(reply.number); guard reply.principalId > 0, reply.number > 0 else { throw CrewFailure.invalidResponse }
            try text(reply.principalLogin, bytes: 256, nonempty: true); try text(reply.postedBody, bytes: 60512)
            guard reply.postedBody.hasSuffix(marker) else { throw CrewFailure.invalidResponse }
        }
    }
}
