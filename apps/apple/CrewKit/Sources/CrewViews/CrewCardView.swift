#if canImport(SwiftUI)
import CrewAPI
import CrewCore
import SwiftUI

struct CrewCardView: View {
    let card: Components.Schemas.JobCard
    let disabled: Bool
    let artifacts: [Components.Schemas.JobArtifact]
    let openArtifact: (String) -> Void
    let send: (Components.Schemas.JobCommand.ActionPayload) -> Void
    @State private var answer = ""
    @State private var acknowledge = false
    @State private var error: String?
    var body: some View {
        GroupBox {
            VStack(alignment: .leading, spacing: 12) {
                switch card {
                case .case1(let question):
                    Label("Question", systemImage: "questionmark.bubble").font(.headline)
                    Text(verbatim: question.question)
                    TextEditor(text: $answer).frame(minHeight: 80).accessibilityLabel("Answer").accessibilityIdentifier("question-answer")
                    Button("Send answer") { send(JobActions.answer(question, text: answer)) }.disabled(answer.isEmpty).accessibilityIdentifier("send-answer")
                case .case2(let approval):
                    Label("Approval needed", systemImage: "checkmark.shield").font(.headline)
                    Text(verbatim: approval.title).font(.headline)
                    Text(verbatim: approval.detail)
                    HStack {
                        Button("Approve") { send(JobActions.decide(approval, approve: true)) }.accessibilityIdentifier("approve-action")
                        Button("Reject", role: .destructive) { send(JobActions.decide(approval, approve: false)) }
                    }
                case .RecoveryCard(let recovery):
                    recoveryView(recovery)
                }
                if disabled { Text("Refresh to check the current state before responding.").font(.caption).foregroundStyle(.secondary) }
                if let error { Text(verbatim: error).foregroundStyle(.red) }
            }.frame(maxWidth: .infinity, alignment: .leading).buttonStyle(.bordered).controlSize(.large).disabled(disabled)
        }.accessibilityIdentifier("owner-card")
    }
    @ViewBuilder private func recoveryView(_ card: Components.Schemas.RecoveryCard) -> some View {
        let fields = RecoveryFields(card)
        Label("Recovery required", systemImage: "exclamationmark.triangle").font(.headline)
        Text(verbatim: fields.partialEffect)
        Text(fields.terminationProven ? "The prior attempt is confirmed stopped." : "The prior attempt is not confirmed stopped. Further effects remain blocked.")
        DisclosureGroup("Evidence") {
            Text(verbatim: fields.evidenceDigest).font(.system(.caption, design: .monospaced)).textSelection(.enabled)
            ForEach(fields.attempts, id: \.self) { attempt in Text(verbatim: attempt).font(.caption).textSelection(.enabled) }
        }
        if fields.dispositions.contains(RecoveryChoice.authorizeLinkedOperation.rawValue) {
            if let scope = fields.linkedScope {
                Text(verbatim: scope.preview).textSelection(.enabled)
                if scope.truncated { Text("Preview · review the complete request below before consenting.").font(.caption) }
                Button("Review full request") { openArtifact(scope.artifactId) }.accessibilityIdentifier("review-recovery-scope")
                if let artifact = matchingScope(fields) { CrewArtifactView(artifact: artifact) }
            }
            Toggle("I understand that a linked attempt may duplicate an earlier effect", isOn: $acknowledge).accessibilityIdentifier("duplication-consent")
                .disabled(matchingScope(fields) == nil)
        }
        ForEach(RecoveryChoice.allCases.filter { fields.dispositions.contains($0.rawValue) }, id: \.rawValue) { choice in
            Button(label(choice)) {
                do { send(try JobActions.recover(card, choice: choice, acknowledged: acknowledge)) }
                catch { self.error = JobPresentation.failure(error) }
            }.disabled(choice == .authorizeLinkedOperation && (!acknowledge || matchingScope(fields) == nil)).accessibilityIdentifier("recovery-\(choice.rawValue)")
        }
    }
    private func matchingScope(_ fields: RecoveryFields) -> Components.Schemas.JobArtifact? {
        guard let offer = fields.linkedScope else { return nil }
        return artifacts.first { artifact in
            guard case .case5(let scope) = artifact else { return false }
            return scope.artifactId == offer.artifactId && scope.scopeDigest == offer.scopeDigest && scope.operationId == fields.operationID
        }
    }
    private func label(_ choice: RecoveryChoice) -> String {
        switch choice {
        case .retainUncertaintyAndStop: "Keep uncertainty and stop automatic work"
        case .adoptVerifiedResult: "Adopt the verified result"
        case .authorizeLinkedOperation: "Authorize a linked attempt"
        }
    }
}
#endif
