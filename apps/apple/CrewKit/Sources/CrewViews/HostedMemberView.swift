#if canImport(SwiftUI)
import CrewAPI
import CrewCore
import SwiftUI

struct HostedMemberView: View {
    let workspace: CrewWorkspace
    let member: Components.Schemas.Member
    @SceneStorage private var conversation: String
    @SceneStorage private var request: String
    @State private var text = ""
    @State private var receipt: Components.Schemas.SendHostedTurnResponse?
    @State private var notice: String?
    @State private var retryText: String?
    @State private var busy = false

    init(workspace: CrewWorkspace, member: Components.Schemas.Member) {
        self.workspace = workspace
        self.member = member
        _conversation = SceneStorage(wrappedValue: "", "hosted-conversation-" + member.memberId)
        _request = SceneStorage(wrappedValue: "", "hosted-request-" + member.memberId)
    }

    var body: some View {
        Form {
            if let receipt {
                Text(verbatim: receipt.reply ?? receipt.status.rawValue.capitalized).textSelection(.enabled)
            }
            if let notice { Text(verbatim: notice) }
            if settled {
                TextField("Message", text: $text, axis: .vertical)
                if text.utf8.count > messageLimit {
                    Text("Message exceeds the limit of \(messageLimit) UTF-8 bytes.")
                }
                Button("Send") { Task { await send() } }.disabled(busy || !canSend || text.isEmpty || text.utf8.count > messageLimit)
            } else {
                if let retryText { Button("Retry same message") { Task { await submit(retryText) } }.disabled(busy || !canSend) }
                Button("Check response") { Task { await check() } }.disabled(busy)
            }
            if !conversation.isEmpty {
                Button("New conversation") { Task { await newConversation() } }.disabled(busy)
            }
        }
        .navigationTitle(member.displayName ?? member.profile)
        .task(id: request) {
            guard !request.isEmpty else { return }
            if let saved = try? await workspace.pendingHostedMessage(member: member.memberId, conversation: conversation, request: request),
               !Task.isCancelled { retryText = saved; text = saved }
            repeat {
                if !busy { await check() }
                guard !settled, receipt?.status != .uncertain, notice == nil else { return }
                do { try await Task.sleep(for: .seconds(2)) } catch { return }
            } while !Task.isCancelled
        }
    }

    private var canSend: Bool {
        workspace.registeredProfiles.contains { $0.profile == member.profile && $0.engine.rawValue == member.engine.rawValue }
    }

    private var messageLimit: Int { member.requestTextBytes ?? 16_384 }

    private var settled: Bool {
        request.isEmpty || receipt.map { [.completed, .failed, .cancelled].contains($0.status) } == true
    }

    @MainActor private func newConversation() async {
        guard !busy else { return }
        busy = true
        defer { busy = false }
        do {
            try await workspace.discardHostedMessage(member: member.memberId, conversation: conversation, request: request)
            conversation = ""; request = ""; retryText = nil; receipt = nil; notice = nil
        } catch { notice = "Could not clear the pending message." }
    }

    @MainActor private func send() async {
        guard !busy, settled else { return }
        if conversation.isEmpty || member.engine == .opencode || member.engine == .cursor { conversation = UUID().uuidString.lowercased() }
        request = UUID().uuidString.lowercased()
        receipt = nil
        retryText = text
        await submit(text)
    }

    @MainActor private func submit(_ message: String) async {
        guard !busy else { return }
        busy = true
        defer { busy = false }
        notice = nil
        do {
            receipt = try await workspace.hostedTurn(member: member.memberId, conversation: conversation, request: request, text: message)
            text = ""; retryText = nil
        } catch CrewFailure.invalidInput {
            request = ""; retryText = nil; notice = "Edit the message before sending again."
        } catch { notice = "Check the response to see whether the message was accepted." }
    }

    @MainActor private func check() async {
        guard !busy else { return }
        busy = true
        defer { busy = false }
        do {
            receipt = try await workspace.hostedTurn(member: member.memberId, conversation: conversation, request: request, text: nil)
            if retryText != nil { text = ""; retryText = nil }
            notice = nil
        } catch CrewFailure.notFound {
            notice = "No receipt for this message. Check again or start a new conversation."
        } catch { notice = "The response is currently unavailable." }
    }
}
#endif
