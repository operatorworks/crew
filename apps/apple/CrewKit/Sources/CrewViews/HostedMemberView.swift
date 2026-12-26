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
                Button("Send") { Task { await send() } }.disabled(busy || text.isEmpty)
            } else {
                Button("Check response") { Task { await check() } }.disabled(busy)
            }
            if !conversation.isEmpty {
                Button("New conversation") { conversation = ""; request = ""; receipt = nil; notice = nil }.disabled(busy)
            }
        }
        .navigationTitle(member.displayName ?? member.profile)
        .task(id: request) {
            guard !request.isEmpty else { return }
            repeat {
                if !busy { await check() }
                guard !settled, receipt?.status != .uncertain, notice == nil else { return }
                do { try await Task.sleep(for: .seconds(2)) } catch { return }
            } while !Task.isCancelled
        }
    }

    private var settled: Bool {
        request.isEmpty || receipt.map { [.completed, .failed, .cancelled].contains($0.status) } == true
    }

    @MainActor private func send() async {
        guard !busy, settled else { return }
        busy = true
        defer { busy = false }
        if conversation.isEmpty || member.engine == .opencode || member.engine == .cursor { conversation = UUID().uuidString.lowercased() }
        request = UUID().uuidString.lowercased()
        receipt = nil
        notice = nil
        do {
            receipt = try await workspace.hostedTurn(member: member.memberId, conversation: conversation, request: request, text: text)
            text = ""
        } catch { notice = "Check the response to see whether the message was accepted." }
    }

    @MainActor private func check() async {
        guard !busy else { return }
        busy = true
        defer { busy = false }
        do {
            receipt = try await workspace.hostedTurn(member: member.memberId, conversation: conversation, request: request, text: nil)
            notice = nil
        } catch CrewFailure.notFound {
            notice = "No receipt for this message. Check again or start a new conversation."
        } catch { notice = "The response is currently unavailable." }
    }
}
#endif
