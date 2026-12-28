#if canImport(SwiftUI)
import CrewAPI
import CrewCore
import SwiftUI

struct CrewAgentForm: View {
    @Bindable var workspace: CrewWorkspace
    @Environment(\.dismiss) private var dismiss
    @State private var name = ""
    @State private var instructions = ""
    @State private var profile = ""
    private var registered: Components.Schemas.ListHostedProfilesResponse.RegisteredProfilesPayloadPayload? {
        workspace.registeredProfiles.first { $0.engine.rawValue + ":" + $0.profile == profile }
    }
    private var supportsInstructions: Bool {
        if let registered { return ContractValidation.acceptsInstructions(engine: registered.engine.rawValue) }
        return workspace.models.contains { $0.profileId == profile }
    }
    var body: some View {
        NavigationStack {
            Form {
                TextField("Agent name", text: $name).accessibilityIdentifier("agent-name")
                Picker("Model", selection: $profile) {
                    Text("Choose a model").tag("")
                    ForEach(workspace.models.filter { $0.readiness == .ready }, id: \.profileId) { model in
                        Text(verbatim: model.modelId.rawValue).tag(model.profileId)
                    }
                    ForEach(workspace.registeredProfiles, id: \.self) { entry in
                        Text(verbatim: (entry.provider ?? entry.engine.rawValue) + " · " + (entry.model ?? entry.profile)).tag(entry.engine.rawValue + ":" + entry.profile)
                    }
                    ForEach(workspace.imageModels, id: \.profile) { model in
                        Text(verbatim: model.state == .ready ? model.label : model.label + " · " + (model.reason ?? model.state.rawValue))
                            .tag(model.profile)
                    }
                }
                if workspace.registeredProfiles.isEmpty && workspace.models.allSatisfy({ $0.readiness != .ready }) { Text("No coding model is ready on this server.").foregroundStyle(.secondary) }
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
                        let result = await workspace.createAgent(name: name, instructions: supportsInstructions ? instructions : "", profile: registered?.profile ?? profile, registeredEngine: registered?.engine.rawValue)
                        if result != .invalid { dismiss() }
                    } }
                        .disabled(workspace.busy || name.isEmpty || (registered == nil && !workspace.models.contains { $0.profileId == profile && $0.readiness == .ready } && !workspace.imageModels.contains { $0.profile == profile && $0.state == .ready })).accessibilityIdentifier("confirm-create-agent")
                }
            }
            .task {
                if let model = workspace.models.first(where: { $0.readiness == .ready }) { profile = model.profileId }
                else if let entry = workspace.registeredProfiles.first { profile = entry.engine.rawValue + ":" + entry.profile }
                else { profile = workspace.imageModels.first(where: { $0.state == .ready })?.profile ?? "" }
            }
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
        workspace.members.filter { member in member.engine == .pi && workspace.models.contains { $0.profileId == member.profile && $0.engine == .pi && $0.readiness == .ready } }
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
