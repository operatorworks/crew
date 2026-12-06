#if canImport(SwiftUI)
import CrewAPI
import CrewCore
import SwiftUI

struct CrewArtifactView: View {
    let artifact: Components.Schemas.JobArtifact
    @State private var visibleLines = 200
    var body: some View {
        GroupBox {
            VStack(alignment: .leading, spacing: 8) {
                switch artifact {
                case .case1(let diff):
                    Label("Changes", systemImage: "doc.text").font(.headline)
                    ForEach(diff.files, id: \.self) { Text(verbatim: $0).font(.caption.monospaced()) }
                    content(diff.content, originalBytes: diff.originalBytes, truncated: diff.truncated, tree: diff.treeDigest)
                case .case2(let test):
                    Label(test.name, systemImage: test.status == .passed ? "checkmark.circle" : test.status == .failed ? "xmark.circle" : "clock").font(.headline)
                    Text(test.status.rawValue.replacingOccurrences(of: "_", with: " ").capitalized).accessibilityIdentifier("test-status")
                    if let code = test.exitCode { Text("Exit code \(code)").font(.caption) }
                    content(test.content, originalBytes: test.originalBytes, truncated: test.truncated, tree: test.treeDigest)
                case .case3(let log):
                    Text("Tool log").font(.headline)
                    content(log.content, originalBytes: log.originalBytes, truncated: log.truncated, tree: log.treeDigest)
                case .case4(let summary):
                    Text("Summary").font(.headline)
                    content(summary.content, originalBytes: summary.originalBytes, truncated: summary.truncated, tree: summary.treeDigest)
                case .case5(let scope):
                    Label("Separate operation", systemImage: "doc.text.magnifyingglass").font(.headline)
                    Text(verbatim: scope.content)
                    request(scope.request)
                case .case6(let scope):
                    Label("New publication", systemImage: "doc.text.magnifyingglass").font(.headline)
                    Text(verbatim: scope.content)
                    publication(scope.review)

                }
            }.frame(maxWidth: .infinity, alignment: .leading)
        }
    }
    @ViewBuilder private func publication(_ review: Components.Schemas.PublicationRecoveryReview) -> some View {
        Text(verbatim: review.repository.owner + "/" + review.repository.name).font(.headline)
        Text(verbatim: "Branch: " + review.branch + " · base: " + review.base).font(.caption)
        Text(verbatim: "Saved commit: " + review.commit).font(.caption.monospaced()).textSelection(.enabled)
        content(review.commitMessage, originalBytes: review.commitMessage.utf8.count, truncated: false, tree: nil)
        Text("Saved test results").font(.headline)
        ForEach(Array(review.tests.enumerated()), id: \.offset) { _, test in
            switch test {
            case .case1(let test): Text(verbatim: test.name + ": " + test.status.rawValue.replacingOccurrences(of: "_", with: " "))
            case .case2(let test):
                Text(verbatim: test.name + ": not run")
                content(test.reason, originalBytes: test.reason.utf8.count, truncated: false, tree: nil)
            }
        }
        switch review.publication {
        case .case1(let push):
            Text(verbatim: "Expected branch value: " + (push.expectedOld ?? "Branch must not exist")).font(.caption.monospaced())
            Text(verbatim: "Push commit: " + push.target).font(.caption.monospaced())
        case .case2(let draft):
            Text(verbatim: "Post as " + draft.principalLogin)
            Text("Draft pull request title").font(.headline)
            content(draft.title, originalBytes: draft.title.utf8.count, truncated: false, tree: nil)
            Text("Complete posted body").font(.headline)
            content(draft.postedBody, originalBytes: draft.postedBody.utf8.count, truncated: false, tree: nil)
        case .case3(let reply):
            Text(verbatim: "Reply to PR #\(reply.number) as " + reply.principalLogin)
            Text("Complete posted body").font(.headline)
            content(reply.postedBody, originalBytes: reply.postedBody.utf8.count, truncated: false, tree: nil)
        }
        if case .case2(let workflow) = review.workflow {
            Text("Workflow and action changes require fresh approval").font(.headline)
            Text(verbatim: "Compare " + workflow.comparisonBase + " with " + workflow.target).font(.caption.monospaced())
            if workflow.analysis == .incomplete { Text("The saved workflow comparison is incomplete.") }
        }
    }
    @ViewBuilder private func request(_ request: Components.Schemas.CodingToolRequest) -> some View {
        switch request {
        case .case1(let read): Text("Read \(read.path)")
        case .case2(let list): Text("List files in \(list.path ?? ".")")
        case .case3(let search):
            Text("Search \(search.path ?? ".") for:")
            content(search.text, originalBytes: search.text.utf8.count, truncated: false, tree: nil)
        case .case4(let write):
            Text(write.expectedDigest == nil ? "Create \(write.path)" : "Replace \(write.path) if unchanged")
            content(write.text, originalBytes: write.text.utf8.count, truncated: false, tree: nil)
        case .case5(let patch):
            Text("Edit \(patch.path) if unchanged")
            Text("Replace:").font(.caption)
            content(patch.oldText, originalBytes: patch.oldText.utf8.count, truncated: false, tree: nil)
            Text("With:").font(.caption)
            content(patch.newText, originalBytes: patch.newText.utf8.count, truncated: false, tree: nil)
        case .case6(let command):
            Text("Run in \(command.cwd ?? ".") · up to \((command.timeoutMs ?? 600000) / 1000) seconds").font(.caption)
            content(command.command, originalBytes: command.command.utf8.count, truncated: false, tree: nil)
        case .case7(let issue):
            Text(verbatim: "Read GitHub issue \(issue.repository.owner)/\(issue.repository.name)#\(issue.number)")
        case .case9(let checkout):
            Text(verbatim: "Checkout source from fetch \(checkout.fetchOperationId)")
        case .case10(let freeze):
            Text("Freeze tracked files and \(freeze.newPaths.count) selected new files")
            if !freeze.newPaths.isEmpty {
                let paths = freeze.newPaths.joined(separator: "\n")
                content(paths, originalBytes: paths.utf8.count, truncated: false, tree: nil)
            }
        case .case12(let commit):
            Text(verbatim: "Commit candidate \(commit.candidateId)")
            Text("Use \(commit.reportIds.count) saved qualification reports").font(.caption)
            content(commit.message, originalBytes: commit.message.utf8.count, truncated: false, tree: nil)
        case .case13(let push):
            Text(verbatim: "Push saved commit \(push.commitId) to the job branch")
        case .case14:
            Text("Read publication and pull request state")
        case .case15(let draft):
            Text("Create a draft pull request")
            Text(verbatim: draft.title).font(.headline)
            content(draft.body, originalBytes: draft.body.utf8.count, truncated: false, tree: nil)
        case .case16(let reply):
            Text("Reply to the job's pull request")
            content(reply.body, originalBytes: reply.body.utf8.count, truncated: false, tree: nil)
        case .case11(let qualification):
            Text(verbatim: "Check candidate \(qualification.candidateId)")
            switch qualification.check {
            case .case1(let check):
                Text(verbatim: check.name)
                Text("Run against the frozen source in \(check.cwd ?? ".") · up to \((check.timeoutMs ?? 600000) / 1000) seconds").font(.caption)
                content(check.command, originalBytes: check.command.utf8.count, truncated: false, tree: nil)
            case .case2(let check):
                Text(verbatim: "Not run: \(check.name)")
                content(check.reason, originalBytes: check.reason.utf8.count, truncated: false, tree: nil)
            }
        case .case8(let fetch):
            Text(verbatim: "Fetch \(fetch.repository.owner)/\(fetch.repository.name) at \(fetch.branch)")
        }
    }
    private func content(_ text: String, originalBytes: Int, truncated: Bool, tree: String?) -> some View {
        let lines = JobPresentation.fileText(text).split(separator: "\n", omittingEmptySubsequences: false)
        return VStack(alignment: .leading) {
            if let tree { Text("Candidate \(tree)").font(.caption.monospaced()).textSelection(.enabled) }
            ForEach(Array(lines.prefix(visibleLines).enumerated()), id: \.offset) { _, line in
                Text(verbatim: String(line)).font(.system(.caption, design: .monospaced)).textSelection(.enabled)
                    .foregroundStyle(line.hasPrefix("+") ? Color.green : line.hasPrefix("-") ? Color.red : Color.primary)
            }
            if lines.count > visibleLines { Button("Show more lines") { visibleLines += 200 } }
            if truncated { Text("Truncated · \(originalBytes) original bytes").font(.caption).foregroundStyle(.secondary) }
        }
    }
}
#endif
