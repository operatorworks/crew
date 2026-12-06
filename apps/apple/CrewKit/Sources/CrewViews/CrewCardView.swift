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
    @State private var approveWorkflows = false
    @State private var reviewingScope = false
    @State private var reviewedScopeIdentity: String?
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
        if fields.linkedScope != nil {
            if let scope = fields.linkedScope {
                Text(verbatim: scope.preview).textSelection(.enabled)
                if scope.truncated { Text("Preview · review the complete request below before consenting.").font(.caption) }
                Button("Review full request") { reviewingScope = true; openArtifact(scope.artifactId) }
                    .accessibilityIdentifier("review-recovery-scope")
                    .sheet(isPresented: $reviewingScope) { scopeReview(fields) }
            }
            Toggle("I understand that this separate operation may duplicate an earlier effect", isOn: $acknowledge)
                .accessibilityIdentifier("duplication-consent").disabled(!scopeReviewed(fields))
            if requiresWorkflowApproval(fields) {
                Toggle("Approve the reviewed workflow and action changes for this new operation", isOn: $approveWorkflows)
                    .disabled(!scopeReviewed(fields)).accessibilityIdentifier("approve-publication-workflows")
            }
        }
        ForEach(RecoveryChoice.allCases.filter { fields.dispositions.contains($0.rawValue) }, id: \.rawValue) { choice in
            Button(label(choice)) {
                do { send(try recoveryAction(card, choice: choice)) }
                catch { self.error = JobPresentation.failure(error) }
            }.disabled((choice == .authorizeLinkedOperation || choice == .authorizeNewPublication) &&
                (!acknowledge || !scopeReviewed(fields) || (choice == .authorizeNewPublication && requiresWorkflowApproval(fields) && !approveWorkflows))).accessibilityIdentifier("recovery-\(choice.rawValue)")
        }
    }
    private func scopeReview(_ fields: RecoveryFields) -> some View {
        NavigationStack {
            ScrollView {
                if let artifact = matchingScope(fields) { CrewArtifactView(artifact: artifact).padding() }
                else {
                    VStack(spacing: 12) {
                        ProgressView("Loading the complete request")
                        Button("Try loading again") { if let scope = fields.linkedScope { openArtifact(scope.artifactId) } }
                    }.padding()
                }
            }
            .navigationTitle("Review full request")
            .toolbar {
                Button("Close") { reviewingScope = false }.accessibilityIdentifier("cancel-recovery-scope")
                Button("Done") {
                    if let scope = fields.linkedScope, matchingScope(fields) != nil {
                        let identity = scope.artifactId + ":" + scope.scopeDigest
                        if reviewedScopeIdentity != identity { acknowledge = false; approveWorkflows = false }
                        reviewedScopeIdentity = identity
                        reviewingScope = false
                    }
                }.disabled(matchingScope(fields) == nil).accessibilityIdentifier("close-recovery-scope")
            }
        }.frame(minWidth: 320, minHeight: 320)
    }
    private func scopeReviewed(_ fields: RecoveryFields) -> Bool {
        guard let scope = fields.linkedScope else { return false }
        return reviewedScopeIdentity == scope.artifactId + ":" + scope.scopeDigest && matchingScope(fields) != nil
    }
    private func matchingScope(_ fields: RecoveryFields) -> Components.Schemas.JobArtifact? {
        guard let offer = fields.linkedScope else { return nil }
        return artifacts.first { artifact in
            switch artifact {
            case .case5(let scope): return offer.kind == .runtime && scope.artifactId == offer.artifactId && scope.scopeDigest == offer.scopeDigest && scope.operationId == fields.operationID
            case .case6(let scope): return offer.kind == .publication && scope.artifactId == offer.artifactId && scope.scopeDigest == offer.scopeDigest && scope.operationId == fields.operationID
            default: return false
            }
        }
    }
    private func requiresWorkflowApproval(_ fields: RecoveryFields) -> Bool {
        guard case .case6(let scope)? = matchingScope(fields), case .case2 = scope.review.workflow else { return false }
        return true
    }
    private func recoveryAction(_ card: Components.Schemas.RecoveryCard, choice: RecoveryChoice) throws -> Components.Schemas.JobCommand.ActionPayload {
        if choice == .authorizeNewPublication {
            guard case .case6(let scope)? = matchingScope(RecoveryFields(card)) else { throw CrewFailure.invalidInput }
            return try JobActions.recoverPublication(card, artifact: scope, acknowledged: acknowledge, approveWorkflows: approveWorkflows)
        }
        return try JobActions.recover(card, choice: choice, acknowledged: acknowledge)
    }
    private func label(_ choice: RecoveryChoice) -> String {
        switch choice {
        case .retainUncertaintyAndStop: "Keep uncertainty and stop automatic work"
        case .adoptVerifiedResult: "Adopt the verified result"
        case .authorizeLinkedOperation: "Authorize a linked attempt"
        case .authorizeNewPublication: "Authorize new publication"
        }
    }
}
#endif
