#if os(iOS)
import CrewCore
import CrewAPI
import SwiftUI

struct CrewCodeView: View {
    let workspace: CrewWorkspace
    @State private var chats: [Components.Schemas.CreateCodeConversationResponse] = []
    @State private var transcript: Components.Schemas.CodeConversationResponse?
    @State private var selected: String?
    @State private var text = ""
    @State private var notice: String?
    @State private var busy = false

    var body: some View {
        NavigationStack {
            List {
                Section("Qwen4 Code") {
                    Button("New conversation") {
                        Task {
                            do {
                                let chat = try await workspace.sparkConnection().createCodeConversation(id: UUID().uuidString.lowercased())
                                selected = chat.id
                            } catch { notice = "Unable to create a conversation." }
                        }
                    }.disabled(!workspace.models.contains { $0.modelId == .qwen4Code && $0.readiness == .ready })
                    ForEach(chats, id: \.id) { chat in
                        Button("Conversation · \(chat.id.prefix(8))") { selected = chat.id }
                    }
                }
                if let transcript, transcript.conversation.id == selected {
                    ForEach(transcript.turns, id: \.id) { turn in
                        Section("Turn \(turn.version)") {
                            Text(verbatim: turn.user)
                            if let answer = turn.assistant { Text(verbatim: answer).textSelection(.enabled) }
                            else { Text(turn.status.rawValue).foregroundStyle(.secondary) }
                            if turn.status == .running || turn.status == .queued {
                                Button("Cancel turn") {
                                    Task {
                                        do { try await workspace.sparkConnection().cancelCodeTurn(chat: transcript.conversation.id, turn: turn.id) }
                                        catch { notice = "Unable to confirm cancellation." }
                                    }
                                }
                            }
                        }
                    }
                    TextField("Message", text: $text, axis: .vertical)
                    Button("Send") {
                        busy = true
                        Task {
                            defer { busy = false }
                            do {
                                _ = try await workspace.sendCodeTurn(chat: transcript.conversation.id, version: transcript.conversation.version, text: text)
                                text = ""
                            } catch { notice = "Unable to confirm the turn." }
                        }
                    }.disabled(busy || text.isEmpty || transcript.turns.contains { $0.status == .running || $0.status == .queued })
                }
                if let notice { Text(verbatim: notice) }
            }
            .navigationTitle("Code conversation")
            .task {
                do { selected = try await workspace.sendCodeTurn(chat: nil) } catch { notice = "Unable to recover the saved turn." }
            }
            .task(id: selected) {
                while !Task.isCancelled {
                    do {
                        let rest = try workspace.sparkConnection()
                        chats = try await rest.codeConversations()
                        if let selected { transcript = try await rest.codeConversation(id: selected) }
                    } catch { notice = "Unable to refresh conversations." }
                    do { try await Task.sleep(for: .seconds(2)) } catch { break }
                }
            }
        }
    }
}
#endif
