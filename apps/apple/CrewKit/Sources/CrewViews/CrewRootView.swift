#if canImport(SwiftUI)
import CrewAPI
import CrewCore
import SwiftUI

public struct CrewRootView: View {
    @Bindable private var workspace: CrewWorkspace
    private let preferences: UserDefaults
    @State private var selectedJob: String?
    @State private var selectedAgent: String?
    @State private var hostedMember: Components.Schemas.Member?
    @State private var imageMember: Components.Schemas.Member?
    @State private var sheet: Sheet?
    #if os(iOS)
    @Environment(\.horizontalSizeClass) private var sizeClass
    #endif
    private enum Sheet: String, Identifiable { case settings, agent, job, notifications
        var id: String { rawValue } }
    public init(workspace: CrewWorkspace, preferences: UserDefaults = .standard) { self.workspace = workspace; self.preferences = preferences }
    public var body: some View {
        Group {
            if workspace.phase != .connected { CrewPairingView(workspace: workspace, preferences: preferences) }
            else { navigation }
        }
        .onChange(of: workspace.phase) { _, value in
            if value != .connected { sheet = nil; selectedJob = nil; selectedAgent = nil; hostedMember = nil; imageMember = nil }
        }
        .onChange(of: workspace.notificationNavigation) { _, value in
            if let value { sheet = nil; selectedAgent = nil; hostedMember = nil; imageMember = nil; selectedJob = value.jobID }
        }
        .sheet(item: $sheet) { item in
            switch item {
            case .settings: CrewSettingsView(workspace: workspace, preferences: preferences)
            case .notifications: CrewNotificationsView(workspace: workspace)
            case .agent: CrewAgentForm(workspace: workspace)
            case .job: CrewJobForm(workspace: workspace) { selectedJob = $0 }
            }
        }
    }
    @ViewBuilder private var navigation: some View {
        #if os(macOS)
        split
        #else
        if sizeClass == .compact {
            NavigationStack {
                sidebar
                    .navigationDestination(item: $hostedMember) { member in HostedMemberView(workspace: workspace, member: member).id(member.memberId) }
                    .navigationDestination(item: $imageMember) { member in CrewImagesView(workspace: workspace, member: member).id(member.memberId) }
                    .navigationDestination(item: $selectedJob) { id in CrewJobLoader(workspace: workspace, jobID: id).id(id) }
            }
        } else { split }
        #endif
    }
    private var split: some View {
        NavigationSplitView {
            sidebar.navigationSplitViewColumnWidth(min: 240, ideal: 280)
        } detail: {
            if let hostedMember {
                HostedMemberView(workspace: workspace, member: hostedMember).id(hostedMember.memberId)
            } else {
                #if os(iOS)
                if let imageMember { CrewImagesView(workspace: workspace, member: imageMember).id(imageMember.memberId) }
                else { jobDetail }
                #else
                jobDetail
                #endif
            }
        }
    }
    @ViewBuilder private var jobDetail: some View {
            if let selectedJob { CrewJobLoader(workspace: workspace, jobID: selectedJob).id(selectedJob) }
            else { ContentUnavailableView("Select a job", systemImage: "bubble.left.and.bubble.right", description: Text("Your agents keep working when you close a window.")) }
    }
    private var sidebar: some View {
        List {
            Section {
                Button("Updates (\(workspace.notificationInbox?.unreadCount ?? 0) unread)", systemImage: "bell") { sheet = .notifications }
                    .accessibilityIdentifier("notification-inbox")
                if let notice = workspace.notificationNotice { Text(verbatim: notice).font(.caption).foregroundStyle(.secondary) }
            }
            if let notice = workspace.featureNotice { Section { Text(verbatim: notice).foregroundStyle(.secondary) } }
            if let error = workspace.error { Section { Text(verbatim: error).foregroundStyle(.red) } }
            Section("Agents") {
                Button("All agents") { selectedAgent = nil; hostedMember = nil; imageMember = nil }
                ForEach(workspace.members, id: \.memberId) { member in
                    Button { selectedAgent = member.memberId
                        hostedMember = member.profile.hasPrefix("managed-") || workspace.registeredProfiles.contains { $0.engine.rawValue == member.engine.rawValue && $0.profile == member.profile } ? member : nil
                        imageMember = member.engine == .image ? member : nil; selectedJob = nil } label: {
                        VStack(alignment: .leading) {
                            Text(verbatim: member.displayName ?? "Agent")
                            Text(verbatim: member.engine.rawValue.capitalized).font(.caption).foregroundStyle(.secondary)
                            if member.instructions != nil { Text("Instructions saved").font(.caption).foregroundStyle(.secondary) }
                        }
                    }.accessibilityIdentifier("agent-\(member.memberId)")
                }
                Button("Create agent", systemImage: "person.badge.plus") { sheet = .agent }.accessibilityIdentifier("create-agent")
            }
            Section("Jobs") {
                ForEach(workspace.jobs.filter { selectedAgent == nil || $0.memberId == selectedAgent }, id: \.jobId) { job in
                    Button { hostedMember = nil; imageMember = nil; selectedJob = job.jobId } label: {
                        VStack(alignment: .leading, spacing: 4) {
                            Text(verbatim: job.title)
                            Text(JobPresentation.execution(job)).font(.caption).foregroundStyle(.secondary)
                            Text(JobPresentation.work(job)).font(.caption).foregroundStyle(.secondary)
                        }
                    }.accessibilityIdentifier("job-\(job.jobId)")
                }
                Button("New job", systemImage: "square.and.pencil") { sheet = .job }.accessibilityIdentifier("new-job")
            }
            if !workspace.requests.isEmpty {
                Section("Saved requests") {
                    ForEach(workspace.requests) { entry in
                        VStack(alignment: .leading) {
                            Text(JobPresentation.requestTitle(entry)).font(.headline)
                            Text(JobPresentation.request(entry))
                            if let text = JobPresentation.requestText(entry) { Text(verbatim: text).font(.caption).textSelection(.enabled) }
                            if entry.phase == .draft || entry.phase == .dispatchedUnknown {
                                Button(entry.phase == .draft ? "Send saved request" : "Retry saved request") { Task { await workspace.retrySaved(entry.commandID) } }
                            }
                        }
                    }
                    Button("Check request status") { Task { await workspace.reconcile() } }
                    Button("Clear completed requests") { Task { await workspace.clearCompleted() } }
                }
            }
        }
        .listStyle(.sidebar)
        .navigationTitle("Crew")
        .toolbar {
            Button("Refresh", systemImage: "arrow.clockwise") { Task { await workspace.refresh() } }.accessibilityIdentifier("refresh-workspace")
            Button("Devices and connection", systemImage: "gearshape") { sheet = .settings }.accessibilityIdentifier("connection-settings")
        }
        .refreshable { await workspace.refresh() }
    }
}

private struct CrewJobLoader: View {
    let workspace: CrewWorkspace
    let jobID: String
    @State private var model: JobScreenModel?
    @State private var error: String?
    var body: some View {
        Group {
            if let model { CrewJobView(model: model) }
            else if let error { ContentUnavailableView("Unable to open job", systemImage: "wifi.slash", description: Text(verbatim: error)) }
            else { ProgressView("Opening job") }
        }
        .task(id: jobID) {
            do {
                let value = try workspace.screen(jobID: jobID)
                await value.restore()
                guard !Task.isCancelled else { return }
                model = value; value.attach()
            } catch { self.error = JobPresentation.failure(error) }
        }
        .onDisappear { model?.detach() }
    }
}
#endif
