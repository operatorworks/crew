#if canImport(SwiftUI)
import CrewAPI
import CrewCore
import SwiftUI

struct CrewNotificationsView: View {
    @Bindable var workspace: CrewWorkspace
    @Environment(\.dismiss) private var dismiss
    var body: some View {
        NavigationStack {
            List {
                Section {
                    Text(workspace.pushDelivery.description).foregroundStyle(.secondary)
                    if let notice = workspace.notificationNotice { Text(verbatim: notice).foregroundStyle(.secondary) }
                }
                if let inbox = workspace.notificationInbox {
                    Section("\(inbox.unreadCount) unread updates") {
                        if inbox.items.isEmpty { Text("No updates yet").foregroundStyle(.secondary) }
                        ForEach(inbox.items, id: \.notificationId) { item in
                            VStack(alignment: .leading, spacing: 8) {
                                Button {
                                    Task { await workspace.openNotification(item) }
                                } label: {
                                    VStack(alignment: .leading, spacing: 4) {
                                        Text(title(item.kind)).fontWeight(item.read ? .regular : .semibold)
                                        Text(item.createdAt, style: .date).font(.caption)
                                        Text(item.createdAt, style: .time).font(.caption)
                                    }.frame(maxWidth: .infinity, alignment: .leading)
                                }.accessibilityIdentifier("notification-\(item.notificationId)")
                                if !item.read {
                                    Button("Mark read") { Task { await workspace.markNotificationRead(item) } }
                                        .font(.caption).accessibilityIdentifier("read-notification-\(item.notificationId)")
                                }
                            }.padding(.vertical, 4)
                        }
                    }
                    if let next = inbox.next {
                        Button("Older updates") { Task { await workspace.refreshNotifications(before: next) } }
                    }
                } else if workspace.notificationNotice == nil { ProgressView("Loading updates") }
                Button("Latest updates") { Task { await workspace.refreshNotifications() } }
            }
            .navigationTitle("Updates")
            .toolbar { Button("Done") { dismiss() } }
            .refreshable { await workspace.refreshNotifications() }
            .task { await workspace.refreshNotifications() }
        }.frame(idealWidth: 520, idealHeight: 620)
    }
    private func title(_ kind: Components.Schemas.JobNotification.KindPayload) -> String {
        switch kind {
        case .question: "A job has a question"
        case .approval: "A job needs approval"
        case .blocked: "A job needs attention"
        case .recoveryRequired: "A job needs a recovery decision"
        case .repairBudget: "PR repair is waiting for its budget"
        case .githubUnavailable: "A job cannot check GitHub yet"
        case .prOpened: "A draft pull request is ready"
        case .terminal: "A job has finished"
        }
    }
}
#endif
