#if canImport(SwiftUI)
import CrewAPI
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
                }
            }.frame(maxWidth: .infinity, alignment: .leading)
        }
    }
    private func content(_ text: String, originalBytes: Int, truncated: Bool, tree: String?) -> some View {
        let lines = text.split(separator: "\n", omittingEmptySubsequences: false)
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
