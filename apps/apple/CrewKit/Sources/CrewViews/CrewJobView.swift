#if canImport(SwiftUI)
import AgentViews
import CrewAPI
import CrewCore
import SwiftUI

struct CrewJobView: View {
    @Bindable var model: JobScreenModel
    @State private var confirmStop = false
    #if os(iOS)
    @Environment(\.horizontalSizeClass) private var sizeClass
    #endif
    var body: some View {
        VStack(spacing: 0) {
            if let snapshot = model.observation.snapshot {
                VStack(alignment: .leading, spacing: 6) {
                    Text(verbatim: snapshot.job.title).font(.title2.bold())
                    Text(JobPresentation.execution(snapshot.job)).font(.headline).accessibilityIdentifier("execution-state")
                    Text(JobPresentation.work(snapshot.job)).foregroundStyle(.secondary)
                    if let watch = snapshot.watch { watchStatus(watch) }
                    HStack {
                        Text("Observed \(snapshot.observedAt.formatted(date: .omitted, time: .standard))").font(.caption)
                        if let raw = snapshot.job.pullRequest, let url = URL(string: raw), url.scheme == "https", url.host == "github.com" { Link("Open pull request", destination: url) }
                    }
                    AgentStatusView(status: JobPresentation.status(model.observation))
                }.frame(maxWidth: .infinity, alignment: .leading).padding()
                controls(snapshot.job)
                ScrollView {
                    VStack(alignment: .leading, spacing: 14) {
                        ForEach(Array(model.observation.displayedMessages.enumerated()), id: \.offset) { _, message in
                            VStack(alignment: message.role == .owner ? .trailing : .leading, spacing: 4) {
                                Text(message.role == .owner ? "You" : message.role == .model ? "Agent" : "System").font(.caption.bold()).foregroundStyle(.secondary)
                                Text(verbatim: message.text).textSelection(.enabled).padding(12)
                                    .background(message.role == .owner ? Color.accentColor.opacity(0.12) : Color.secondary.opacity(0.10), in: RoundedRectangle(cornerRadius: 12))
                                    .accessibilityIdentifier("message-\(message.messageId)")
                                if message.phase != .committed { Text(message.phase == .partial ? "Partial" : "Abandoned partial output").font(.caption).foregroundStyle(.secondary) }
                                if message.truncated { Text("Output truncated").font(.caption).foregroundStyle(.secondary) }
                            }.frame(maxWidth: .infinity, alignment: message.role == .owner ? .trailing : .leading)
                        }
                        ForEach(snapshot.activeTools, id: \.operationId) { tool in
                            GroupBox {
                                VStack(alignment: .leading, spacing: 6) {
                                    Label(tool.name, systemImage: "terminal")
                                    Text(tool.phase == .running ? "Running" : tool.phase == .stopping ? "Stopping" : "Recovery required").font(.caption)
                                    Text(verbatim: tool.text).font(.system(.caption, design: .monospaced)).textSelection(.enabled)
                                    if tool.truncated { Text("Log truncated · \(tool.originalBytes) original bytes").font(.caption) }
                                }.frame(maxWidth: .infinity, alignment: .leading)
                            }
                        }
                        ForEach(Array(snapshot.cards.enumerated()), id: \.offset) { _, card in
                            CrewCardView(card: card, disabled: model.busy || model.observation.isStale || model.pendingCard(card), artifacts: model.artifacts,
                                openArtifact: { id in Task { await model.loadArtifact(id) } }) { action in Task { await model.send(action) } }
                                .id(cardIdentity(card))
                        }
                        history
                        ForEach(Array(standaloneArtifacts.enumerated()), id: \.offset) { _, artifact in CrewArtifactView(artifact: artifact) }
                        if !model.requests.isEmpty {
                            GroupBox("Saved requests") {
                                VStack(alignment: .leading) {
                                    ForEach(model.requests) { request in
                                        HStack {
                                            VStack(alignment: .leading) {
                                                Text(JobPresentation.requestTitle(request)).font(.headline)
                                                Text(JobPresentation.request(request))
                                                if let text = JobPresentation.requestText(request) { Text(verbatim: text).font(.caption).textSelection(.enabled) }
                                            }
                                            Spacer()
                                            if request.phase == .draft || request.phase == .dispatchedUnknown {
                                                Button(request.phase == .draft ? "Send saved request" : "Retry saved request") { Task { await model.retrySaved(request.commandID) } }.disabled(model.busy)
                                            }
                                        }
                                    }
                                    Button("Check status") { Task { await model.checkRequests() } }
                                }
                            }
                        }
                    }.padding()
                }.accessibilityIdentifier("job-transcript")
                composer(disabled: snapshot.job.desired == .stopped || snapshot.job.work == .merged || snapshot.job.work == .closedUnmerged)
            } else {
                ContentUnavailableView("Waiting for job state", systemImage: "bubble.left", description: Text("Refresh to connect to the server."))
            }
            if let error = model.error { Text(verbatim: error).font(.callout).foregroundStyle(.red).padding().accessibilityIdentifier("job-error") }
        }
        .toolbar { Button("Reconnect", systemImage: "arrow.clockwise") { Task { await model.refresh(); model.resume() } }.accessibilityIdentifier("reconnect-job") }
        .confirmationDialog("Stop automatic work for this job? Changes remain available. Active tools may still be stopping until the server confirms.", isPresented: $confirmStop) {
            Button("Stop automatic work", role: .destructive) { Task { await model.send(JobActions.control(.stop)) } }.accessibilityIdentifier("confirm-stop")
        }
        .navigationTitle("Job")
        #if os(iOS)
        .navigationBarTitleDisplayMode(.inline)
        #endif
    }
    @ViewBuilder private func watchStatus(_ watch: Components.Schemas.JobWatchStatus) -> some View {
        VStack(alignment: .leading, spacing: 4) {
            Text(JobPresentation.watchRepair(watch)).font(.subheadline.bold()).accessibilityIdentifier("pr-watch-status")
            if let checked = watch.lastCheckedAt {
                Text("Last successful PR check: \(checked.formatted(date: .abbreviated, time: .shortened))")
            } else { Text("Waiting for the first successful PR check.") }
            if watch.lifecycle == .open {
                Text("Next scheduled check: \(watch.nextCheckAt.formatted(date: .abbreviated, time: .shortened))")
            }
            if let failure = JobPresentation.watchReadFailure(watch) { Text(failure) }
            switch watch.repair {
            case .case3(let repair): Text("Repair deadline: \(repair.deadline.formatted(date: .abbreviated, time: .shortened))")
            case .case4(let retry): Text("Next repair eligible: \(retry.at.formatted(date: .abbreviated, time: .shortened))")
            case .case5(let budget): Text("Repair budget resets: \(budget.at.formatted(date: .abbreviated, time: .shortened))")
            default: EmptyView()
            }
            if let outcome = JobPresentation.watchOutcome(watch) { Text(outcome) }
        }.font(.caption).foregroundStyle(.secondary)
    }
    private var standaloneArtifacts: [Components.Schemas.JobArtifact] {
        model.artifacts.filter { artifact in
            let identity: (artifact: String, digest: String, operation: String, kind: RecoveryScopeFields.Kind)
            switch artifact {
            case .case5(let scope): identity = (scope.artifactId, scope.scopeDigest, scope.operationId, .runtime)
            case .case6(let scope): identity = (scope.artifactId, scope.scopeDigest, scope.operationId, .publication)
            default: return true
            }
            let presentedByCard = model.observation.snapshot?.cards.contains { card in
                guard case .RecoveryCard(let recovery) = card else { return false }
                let fields = RecoveryFields(recovery)
                return fields.linkedScope?.artifactId == identity.artifact && fields.linkedScope?.scopeDigest == identity.digest && fields.operationID == identity.operation && fields.linkedScope?.kind == identity.kind
            } ?? false
            return !presentedByCard
        }
    }
    private func controls(_ job: Components.Schemas.Job) -> some View {
        LazyVGrid(columns: [GridItem(.adaptive(minimum: 100))]) {
            ForEach(JobControl.allCases, id: \.rawValue) { control in
                Button(control.rawValue.capitalized) {
                    if control == .stop { confirmStop = true }
                    else { Task { await model.send(JobActions.control(control)) } }
                }.frame(minHeight: 44).buttonStyle(.bordered)
                    .disabled(model.busy || model.observation.isStale || !JobActions.enabled(control, job: job) || model.pendingControl(control))
                    .accessibilityIdentifier("control-\(control.rawValue)")
            }
        }.padding(.horizontal)
    }
    private func composer(disabled: Bool) -> some View {
        VStack(alignment: .leading) {
            if !model.draft.isEmpty { Text(model.draftIsSaved ? "Draft saved" : model.draftSaveFailed ? "Draft not saved. Copy your message before closing." : "Saving draft").font(.caption).foregroundStyle(model.draftSaveFailed ? Color.red : Color.secondary).accessibilityIdentifier("draft-state") }
            HStack(alignment: .bottom) {
            TextEditor(text: Binding(get: { model.draft }, set: { model.editDraft($0) }))
                #if os(iOS)
                .frame(minHeight: 64, maxHeight: sizeClass == .compact ? 88 : 130)
                #else
                .frame(minHeight: 64, maxHeight: 130)
                #endif
                .autocorrectionDisabled().accessibilityLabel("Message").accessibilityIdentifier("job-composer")
                .disabled(disabled || model.busy)
            Button("Send", systemImage: "arrow.up") { Task { await model.sendMessage() } }
                .keyboardShortcut(.return, modifiers: .command).buttonStyle(.borderedProminent)
                .disabled(disabled || model.busy || model.draft.isEmpty).accessibilityIdentifier("send-message")
            }
        }.padding()
    }
    private var history: some View {
        VStack(alignment: .leading) {
            HStack {
                if model.hasPreviousHistory {
                    Button("Start of history") { Task { await model.firstHistory() } }.accessibilityIdentifier("history-start")
                    Button("Previous history page") { Task { await model.previousHistory() } }.accessibilityIdentifier("history-previous")
                }
                Button("Load more history") { Task { await model.loadHistory() } }.disabled(!model.hasMoreHistory).accessibilityIdentifier("load-history")
            }.disabled(model.historyLoading)
            if model.hasPreviousHistory { Text("Use the history buttons to move between earlier messages.").font(.caption).foregroundStyle(.secondary) }
            ForEach(model.observation.history, id: \.sequence) { event in
                if case .case6(let ref) = event.payload {
                    Button("Open file or test result") { Task { await model.loadArtifact(ref.artifactId) } }.accessibilityIdentifier("artifact-\(ref.artifactId)")
                }
            }
        }
    }
    private func cardIdentity(_ card: Components.Schemas.JobCard) -> String {
        switch card { case .case1(let value): "\(value.cardId)-\(value.version)"; case .case2(let value): "\(value.cardId)-\(value.version)"; case .RecoveryCard(let card): "\(RecoveryFields(card).cardID)-\(RecoveryFields(card).version)" }
    }
}
#endif
