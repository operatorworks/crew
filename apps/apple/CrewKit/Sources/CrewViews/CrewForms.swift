#if canImport(SwiftUI)
import CrewAPI
import CrewCore
import SwiftUI

struct CrewAgentForm: View {
    @Bindable var workspace: CrewWorkspace
    @Environment(\.dismiss) private var dismiss
    @State private var name = ""
    @State private var instructions = ""
    private typealias Choice = CrewWorkspace.AgentChoice
    private struct Row: Hashable {
        let choice: Choice
        let label: String
        let ready: Bool
    }
    @State private var harness = ""
    @State private var selection: Choice?
    @State private var selectionLost = false
    private var rows: [Row] {
        var result = workspace.models.map {
            Row(choice: .coding(profile: $0.profileId), label: $0.modelId.rawValue + " · Coding", ready: $0.readiness == .ready)
        }
        result += workspace.creationChoices.filter { $0.launchMode == .hosted }.map {
            Row(choice: .hosted(engine: $0.engine.rawValue, profile: $0.profile), label: $0.label, ready: true)
        }
        result += workspace.imageModels.map {
            Row(choice: .image(profile: $0.profile), label: $0.state == .ready ? $0.label : $0.label + " · " + ($0.reason ?? $0.state.rawValue), ready: $0.state == .ready)
        }
        let groups = Dictionary(grouping: result) { [$0.choice.harness, $0.label] }
        return result.map { row in
            guard let peers = groups[[row.choice.harness, row.label]], peers.count > 1 else { return row }
            let profile = row.choice.profile
            var length = 6
            while length < profile.count && peers.contains(where: { $0.choice != row.choice && $0.choice.profile.suffix(length) == profile.suffix(length) }) { length += 1 }
            return Row(choice: row.choice, label: row.label + " · " + profile.suffix(length), ready: row.ready)
        }
    }
    private var harnesses: [String] { Set(rows.map { $0.choice.harness }).sorted() }
    private var visible: [Row] { rows.filter { $0.choice.harness == harness } }
    private var supportsInstructions: Bool {
        guard let selection else { return false }
        switch selection {
        case .coding: return true
        case .image: return false
        case let .hosted(engine, _): return ContractValidation.acceptsInstructions(engine: engine)
        }
    }
    private func refreshSelection() {
        if !harness.isEmpty && !harnesses.contains(harness) {
            selectionLost = true
            harness = ""
            selection = nil
        } else if let selection, !visible.contains(where: { $0.choice == selection && $0.ready }) {
            selectionLost = true
            self.selection = nil
        } else if harness.isEmpty && !selectionLost && harnesses.count == 1 {
            harness = harnesses[0]
        } else if selection == nil && !selectionLost {
            let ready = visible.filter(\.ready)
            if ready.count == 1 { selection = ready[0].choice }
        }
    }
    var body: some View {
        NavigationStack {
            Form {
                TextField("Agent name", text: $name).accessibilityIdentifier("agent-name")
                Picker("Harness", selection: $harness) {
                    Text("Choose a harness").tag("")
                    ForEach(harnesses, id: \.self) { value in
                        Text(["image": "Image generation", "opencode": "OpenCode", "codex": "Codex"][value] ?? value.capitalized).tag(value)
                    }
                }
                .accessibilityIdentifier("agent-harness")
                Picker("Model", selection: $selection) {
                    Text("Choose a model").tag(nil as Choice?)
                    ForEach(visible, id: \.choice) { row in
                        Text(verbatim: row.label).tag(Optional(row.choice)).disabled(!row.ready)
                    }
                }.disabled(harness.isEmpty).accessibilityIdentifier("agent-model")
                if selectionLost && selection == nil { Text("The selected model is no longer available. Choose a model.") }
                if workspace.creationChoices.isEmpty && workspace.models.allSatisfy({ $0.readiness != .ready }) { Text("No coding model is ready on this server.").foregroundStyle(.secondary) }
                if workspace.imageModels.isEmpty { Text("No image source available.") }
                if supportsInstructions { Section("Instructions") {
                    TextEditor(text: $instructions).frame(minHeight: 150).autocorrectionDisabled().accessibilityIdentifier("agent-instructions")
                    Text("Saved with the agent. Each job keeps the instructions it started with.").font(.caption).foregroundStyle(.secondary)
                }
                }
                if let error = workspace.error { Text(verbatim: error).foregroundStyle(.red) }
            }
            .navigationTitle("Create agent")
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button("Cancel") { dismiss() } }
                ToolbarItem(placement: .confirmationAction) {
                    Button("Create") { Task {
                        guard let selection, selection.harness == harness else { return }
                        let result = await workspace.createAgent(name: name, instructions: supportsInstructions ? instructions : "", choice: selection)
                        if result != .invalid { dismiss() }
                    } }
                        .disabled(workspace.busy || name.isEmpty || !visible.contains { $0.choice == selection && $0.ready }).accessibilityIdentifier("confirm-create-agent")
                }
            }
            .onChange(of: harness) { _, value in
                selection = nil
                if !value.isEmpty {
                    selectionLost = false
                    refreshSelection()
                }
            }
            .onChange(of: selection) { _, value in if value != nil { selectionLost = false } }
            .onChange(of: rows, initial: true) { _, _ in refreshSelection() }
        }.frame(idealWidth: 520, idealHeight: 600)
    }
}
struct CrewJobForm: View {
    @Bindable var workspace: CrewWorkspace
    let open: (String) -> Void
    @Environment(\.dismiss) private var dismiss
    @State private var member = ""
    @State private var text = ""
    private var available: [Components.Schemas.Member] {
        workspace.members.filter { member in member.launchMode == .coding && workspace.models.contains { $0.profileId == member.profile && $0.engine == .pi && $0.readiness == .ready } }
    }
    var body: some View {
        NavigationStack {
            Form {
                Picker("Agent", selection: $member) {
                    Text("Choose an agent").tag("")
                    ForEach(available, id: \.memberId) { agent in Text(verbatim: agent.displayName ?? "Agent").tag(agent.memberId) }
                }
                if available.isEmpty { Text("Create an agent with a ready coding model first.") }
                Section("What should your agent work on?") {
                    Text("Paste a GitHub issue URL or describe the change.").foregroundStyle(.secondary)
                    TextEditor(text: $text).frame(minHeight: 200).autocorrectionDisabled().accessibilityIdentifier("new-job-message")
                }
                if let error = workspace.error { Text(verbatim: error).foregroundStyle(.red) }
            }
            .navigationTitle("New job")
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button("Cancel") { dismiss() } }
                ToolbarItem(placement: .confirmationAction) {
                    Button("Start job") { Task {
                        switch await workspace.createJob(memberID: member, text: text) {
                        case .confirmed(let id): open(id); dismiss()
                        case .saved: dismiss()
                        case .invalid: break
                        }
                    } }
                        .disabled(workspace.busy || !available.contains { $0.memberId == member } || text.isEmpty).accessibilityIdentifier("start-job")
                }
            }.task { member = available.first?.memberId ?? "" }
        }.frame(idealWidth: 560, idealHeight: 600)
    }
}
#endif
