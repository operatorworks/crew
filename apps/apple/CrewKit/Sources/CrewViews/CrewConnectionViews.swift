#if canImport(SwiftUI)
import CrewAPI
import CrewCore
import SwiftUI
#if os(iOS)
import UIKit
#endif

struct CrewPairingView: View {
    @Bindable var workspace: CrewWorkspace
    let preferences: UserDefaults
    @State private var address = ""
    @State private var invitation = ""
    @State private var name = ""
    private var platform: Components.Schemas.PairDevice.PlatformPayload {
        #if os(macOS)
        .macos
        #else
        UIDevice.current.userInterfaceIdiom == .pad ? .ipados : .ios
        #endif
    }
    var body: some View {
        NavigationStack {
            Form {
                Section {
                    Text("Your coding agents, wherever you are.").font(.title2)
                    Text("Connect to your Crew server. Jobs continue on the server when you close the app.").foregroundStyle(.secondary)
                }
                if workspace.phase == .setup {
                    Section("Server") {
                        TextField("HTTPS server address", text: $address).autocorrectionDisabled().accessibilityIdentifier("server-address")
                        Button("Connect") {
                            Task {
                                await workspace.connect(address)
                                if workspace.phase != .setup { preferences.set(workspace.server, forKey: "crew.server") }
                            }
                        }.disabled(workspace.busy || address.isEmpty).accessibilityIdentifier("connect-server")
                    }
                } else if let pending = workspace.pendingDeviceName {
                    Section("Enrollment awaiting confirmation") {
                        Text(verbatim: pending)
                        Text("The saved enrollment can be retried without creating another device.")
                        Button("Retry saved enrollment") { Task { await workspace.retryPairing() } }.disabled(workspace.busy).accessibilityIdentifier("retry-pairing")
                    }
                } else {
                    Section("Pair this device") {
                        Text(verbatim: workspace.server).font(.caption)
                        TextField("Device name", text: $name).accessibilityIdentifier("device-name")
                        SecureField("Invitation", text: $invitation).autocorrectionDisabled().accessibilityIdentifier("pairing-invitation")
                        Button("Pair device") {
                            Task { await workspace.pair(invitation: invitation, name: name, platform: platform); if workspace.pendingDeviceName != nil || workspace.phase == .connected { invitation = "" } }
                        }.disabled(workspace.busy || name.isEmpty || invitation.isEmpty).accessibilityIdentifier("pair-device")
                    }
                }
                if let error = workspace.error { Section { Text(verbatim: error).foregroundStyle(.red).accessibilityIdentifier("connection-error") } }
                if workspace.phase != .setup {
                    Button("Forget this connection", role: .destructive) { Task { await workspace.signOut(); preferences.removeObject(forKey: "crew.server") } }
                }
                if workspace.busy { ProgressView("Connecting") }
            }
            .formStyle(.grouped).navigationTitle("Connect to Crew")
            .frame(idealWidth: 480)
            .task {
                #if os(macOS)
                name = "Mac"
                #else
                name = UIDevice.current.userInterfaceIdiom == .pad ? "iPad" : "iPhone"
                #endif
                address = preferences.string(forKey: "crew.server") ?? ""
            }
        }
    }
}

struct CrewSettingsView: View {
    @Bindable var workspace: CrewWorkspace
    let preferences: UserDefaults
    @Environment(\.dismiss) private var dismiss
    @State private var revoke: String?
    var body: some View {
        NavigationStack {
            Form {
                Section("Connected server") {
                    Text(verbatim: workspace.server).textSelection(.enabled)
                    Button("Refresh") { Task { await workspace.refresh() } }
                }
                Section("Provider accounts") {
                    if let accounts = workspace.providerAccounts {
                        ForEach(Array(Set(accounts.templates.map { $0.provider.rawValue } + accounts.slots.filter { !$0.disconnected }.map { $0.provider.rawValue })).sorted(), id: \.self) { provider in
                            NavigationLink(provider) {
                                ProviderAccountForm(workspace: workspace, provider: provider, accounts: accounts)
                            }
                        }
                        if accounts.templates.isEmpty { Text("This server offers no provider models.") }
                    }
                    Button("Refresh provider accounts") { Task { await workspace.refreshProviderAccounts() } }
                }
                .task { await workspace.refreshProviderAccounts() }
                Section("Devices") {
                    ForEach(workspace.devices, id: \.deviceId) { device in
                        HStack {
                            VStack(alignment: .leading) {
                                Text(verbatim: device.name)
                                Text(device.revokedAt == nil ? "Connected" : "Revoked").font(.caption).foregroundStyle(.secondary)
                            }
                            Spacer()
                            if device.revokedAt == nil { Button("Revoke", role: .destructive) { revoke = device.deviceId } }
                        }
                    }
                }
                Section("Notifications") {
                    Text(workspace.pushDelivery.description).accessibilityIdentifier("push-delivery-status")
                    Button("Enable push notifications") { Task { await workspace.enableNotifications() } }
                        .accessibilityIdentifier("enable-notifications")
                    Button("Turn off push in Crew") { Task { await workspace.disableNotifications() } }
                        .accessibilityIdentifier("disable-notifications")
                    Text("Your jobs and in-app updates work with notifications off.").font(.caption).foregroundStyle(.secondary)
                }
                Section("Pair another device") {
                    if let invitation = workspace.invitation {
                        Text(verbatim: invitation).font(.system(.body, design: .monospaced)).textSelection(.enabled).privacySensitive()
                        Text("This invitation expires after ten minutes. Share it only with your other device.").font(.caption)
                        Button("Hide invitation") { workspace.hideInvitation() }
                    } else { Button("Create invitation") { Task { await workspace.createInvitation() } }.disabled(workspace.busy) }
                }
                if let error = workspace.error { Text(verbatim: error).foregroundStyle(.red) }
                Section {
                    Button("Sign out on this device", role: .destructive) {
                        Task { await workspace.signOut(); preferences.removeObject(forKey: "crew.server"); dismiss() }
                    }
                    Text("Signing out disconnects this app. Your jobs continue on the server.").font(.caption)
                }
            }
            .formStyle(.grouped).navigationTitle("Devices and connection")
            .toolbar { Button("Done") { dismiss() } }
            .confirmationDialog("Revoke this device's access? Its jobs will keep running.", isPresented: Binding(get: { revoke != nil }, set: { if !$0 { revoke = nil } })) {
                Button("Revoke access", role: .destructive) { if let revoke { Task { await workspace.revoke(revoke) } }; revoke = nil }
            }
        }.frame(idealWidth: 520, idealHeight: 620).onDisappear { workspace.hideInvitation() }
    }
}
private struct ProviderAccountForm: View {
    @Bindable var workspace: CrewWorkspace
    let provider: String
    let accounts: Components.Schemas.ProviderSettingsResponse
    @Environment(\.scenePhase) private var scenePhase
    @State private var selected = Set<String>()
    @State private var fields: [String: String] = [:]

    var body: some View {
        let current = workspace.providerAccounts ?? accounts
        let templates = current.templates.filter { $0.provider.rawValue == provider }
        let names = Set(templates.filter { selected.contains($0.id) }.flatMap(\.secretFields)).sorted()
        let slot = current.slots.first { $0.provider.rawValue == provider }
        Form {
            Section("Models") {
                ForEach(templates, id: \.id) { template in
                    Toggle(template.model, isOn: Binding(get: { selected.contains(template.id) }, set: { enabled in
                        if enabled { selected.insert(template.id) } else { selected.remove(template.id) }
                    }))
                    if let model = current.models.first(where: { $0.templateId == template.id }) {
                        Text(verbatim: model.status.rawValue).font(.caption)
                        if case .case2 = template.validation, model.status == .unavailable {
                            Text("Replace the key to authorize a new connection test.").font(.caption)
                        }
                        if let slot, case .case2(let budget) = template.validation, model.status == .stored {
                            Text("One paid request, up to \(budget.maxInputTokens) input and \(budget.maxOutputTokens) output tokens.")
                            Button("Test connection") {
                                Task { await workspace.changeProvider(provider, revision: slot.revision, action: .test(template: template.id, policyDigest: template.policyDigest)) }
                            }.disabled(workspace.busy)
                        }
                    }
                }
            }
            if scenePhase == .active {
                ForEach(names, id: \.self) { name in
                    SecureField(name, text: Binding(get: { fields[name] ?? "" }, set: { fields[name] = $0 }))
                        .privacySensitive().autocorrectionDisabled()
                }
            }
            Button(slot?.disconnected == false ? "Replace key" : "Save key") {
                let input = fields.filter { names.contains($0.key) }, choices = selected.sorted()
                fields.removeAll()
                Task { await workspace.changeProvider(provider, revision: slot?.revision ?? 0, action: .save(templates: choices, secrets: input)) }
            }.disabled(workspace.busy || names.isEmpty || names.contains { fields[$0, default: ""].isEmpty })
            if let slot, !slot.disconnected {
                Button("Disconnect", role: .destructive) {
                    fields.removeAll()
                    Task { await workspace.changeProvider(provider, revision: slot.revision, action: .disconnect) }
                }.disabled(workspace.busy)
            }
            if let notice = workspace.providerNotice { Text(verbatim: notice) }
            if let error = workspace.error { Text(verbatim: error) }
        }
        .opacity(scenePhase == .active ? 1 : 0)
        .privacySensitive()
        .navigationTitle(provider)
        .toolbar { Button("Refresh status") { Task { await workspace.refreshProviderAccounts() } } }
        .onDisappear { fields.removeAll() }
        .onChange(of: scenePhase) { _, phase in if phase != .active { fields.removeAll() } }
        .onChange(of: workspace.server) { fields.removeAll(); selected.removeAll() }
        .onChange(of: workspace.phase) { fields.removeAll(); selected.removeAll() }
    }
}
#endif
