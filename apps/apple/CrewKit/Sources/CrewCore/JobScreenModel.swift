import CrewAPI
import Foundation
import Observation

@MainActor @Observable public final class JobScreenModel {
    private struct LoadedArtifact {
        let id: String
        let value: Components.Schemas.JobArtifact
    }
    public let jobID: String
    public private(set) var observation: JobObservationReducer
    public private(set) var draft = ""
    public private(set) var draftSaveFailed = false
    public private(set) var requests: [JournalEntry] = []
    public var artifacts: [Components.Schemas.JobArtifact] { loadedArtifacts.map(\.value) }
    public private(set) var error: String?
    public private(set) var busy = false
    private let rest: NativeREST
    private let journal: CommandJournal
    private let commands: NativeCommands
    private let observer: any JobObserver
    private let authenticationFailed: @MainActor () -> Void
    private var draftID: String?
    private var draftRevision = 0
    private var draftSave: Task<Void, Never>?
    private var connection: Task<Void, Never>?
    private var observers = 0
    private var connectionGeneration = 0
    private var loadedArtifacts: [LoadedArtifact] = []
    private var historyLoaded = false
    public private(set) var historyLoading = false
    public private(set) var historyAfter = 0
    private static let historyPageSize = 20
    public var draftIsSaved: Bool {
        guard let draftID, let entry = requests.first(where: { $0.commandID == draftID && $0.phase == .draft }),
              let body = try? CrewJSON.decoder().decode(Components.Schemas.JobCommand.self, from: entry.exactBody), case .case1(let message) = body.action else { return draft.isEmpty }
        return message.text.utf8.elementsEqual(draft.utf8)
    }
    public var hasMoreHistory: Bool {
        !historyLoaded || observation.historyNext != nil || (observation.history.last?.sequence ?? 0) < (observation.watermark ?? 0)
    }
    public var hasPreviousHistory: Bool { historyLoaded && historyAfter > 0 }
    public func pendingControl(_ control: JobControl) -> Bool {
        pendingActions.contains { if case .case2(let value) = $0 { return value.kind.rawValue == control.rawValue }; return false }
    }
    public func pendingCard(_ card: Components.Schemas.JobCard) -> Bool {
        pendingActions.contains { JobActions.target($0) == JobActions.target(card) }
    }
    private var pendingActions: [Components.Schemas.JobCommand.ActionPayload] {
        requests.compactMap { entry in
            if let receipt = entry.receipt {
                switch receipt.outcome { case .case2, .case3: return nil; default: break }
            }
            return try? CrewJSON.decoder().decode(Components.Schemas.JobCommand.self, from: entry.exactBody).action
        }
    }

    public init(jobID: String, rest: NativeREST, journal: CommandJournal, commands: NativeCommands, observer: any JobObserver = LiveJobObserver(), authenticationFailed: @escaping @MainActor () -> Void = {}) throws {
        self.jobID = try ContractValidation.identifier(jobID)
        observation = try JobObservationReducer(jobID: jobID)
        self.rest = rest; self.journal = journal; self.commands = commands; self.observer = observer; self.authenticationFailed = authenticationFailed
    }
    public func restore() async {
        await reloadRequests()
        guard draftID == nil, draft.isEmpty else { return }
        for entry in requests where entry.phase == .draft {
            guard let body = try? CrewJSON.decoder().decode(Components.Schemas.JobCommand.self, from: entry.exactBody), case .case1(let message) = body.action else { continue }
            draftID = entry.commandID; draft = message.text
            break
        }
    }
    public func editDraft(_ text: String) {
        guard !busy else { return }
        do { try ContractValidation.text(text, bytes: 65_536) }
        catch { self.error = "Your message is too long or contains unsupported text."; return }
        draft = text; draftRevision += 1; draftSaveFailed = false
        let revision = draftRevision
        if draftID == nil { draftID = UUID().uuidString.lowercased() }
        guard let id = draftID else { return }
        let previousSave = draftSave
        draftSave = Task { [weak self] in
            await previousSave?.value
            guard let self, revision == self.draftRevision else { return }
            do {
                if text.isEmpty { try await self.journal.discardUnsent(commandID: id) }
                else { _ = try await self.journal.saveDraft(.init(commandId: id, action: .case1(.init(kind: .message, text: text))), jobID: self.jobID) }
                await self.reloadRequests()
            } catch {
                guard revision == self.draftRevision else { return }
                self.draftSaveFailed = true; self.report(error)
            }
        }
    }
    public func flushDraft() async { await draftSave?.value }
    public func sendMessage() async {
        guard !busy, !draft.isEmpty else { return }
        busy = true; defer { busy = false }
        await flushDraft()
        guard let id = draftID else { return }
        do {
            _ = try await journal.saveDraft(.init(commandId: id, action: .case1(.init(kind: .message, text: draft))), jobID: jobID)
            _ = try await commands.sendExplicitly(commandID: id)
            draft = ""; draftID = nil; draftRevision += 1
            await refresh()
        } catch {
            self.report(error)
            if let entry = await journal.allEntries().first(where: { $0.commandID == id }), entry.phase != .draft {
                draft = ""; draftID = nil; draftRevision += 1
            }
        }
        await reloadRequests()
    }
    public func send(_ action: Components.Schemas.JobCommand.ActionPayload) async {
        guard !busy else { return }
        if case .case2(let value) = action, let control = JobControl(rawValue: value.kind.rawValue), pendingControl(control) { return }
        if let target = JobActions.target(action), pendingActions.contains(where: { JobActions.target($0) == target }) { return }
        busy = true; defer { busy = false }
        do {
            // Refresh before decisions. The card version/revision in the action still binds the exact intent.
            let latest = try await rest.snapshot(jobID: jobID)
            try observation.replace(latest)
            try JobActions.validate(action, snapshot: latest)
            let body = Components.Schemas.JobCommand(commandId: UUID().uuidString.lowercased(), action: action)
            let entry = try await journal.prepare(body, jobID: jobID)
            _ = try await commands.sendExplicitly(commandID: entry.commandID)
            await refresh()
        } catch { self.report(error) }
        await reloadRequests()
    }
    public func retrySaved(_ id: String) async {
        guard !busy else { return }
        busy = true; defer { busy = false }
        do { _ = try await commands.sendExplicitly(commandID: id); await refresh() }
        catch { self.report(error) }
        await reloadRequests()
    }
    public func checkRequests() async {
        do { try await commands.reconcile() } catch { self.report(error) }
        await reloadRequests()
    }
    public func refresh() async {
        do {
            let value = try await rest.snapshot(jobID: jobID)
            guard !Task.isCancelled else { return }
            try observation.replace(value); error = nil
        } catch {
            guard !Task.isCancelled else { return }
            observation.disconnected(); self.report(error)
        }
    }
    public func loadHistory() async {
        guard hasMoreHistory else { return }
        let after = observation.historyNext ?? observation.history.last?.sequence ?? 0
        await loadHistory(after: after)
    }
    public func previousHistory() async {
        guard hasPreviousHistory else { return }
        await loadHistory(after: max(0, historyAfter - Self.historyPageSize))
    }
    public func firstHistory() async { await loadHistory(after: 0) }
    private func loadHistory(after: Int) async {
        guard !historyLoading else { return }
        historyLoading = true
        defer { historyLoading = false }
        do {
            let page = try await rest.history(jobID: jobID, after: after, limit: Self.historyPageSize)
            guard !Task.isCancelled else { return }
            var next = observation
            try next.beginHistory(after: after)
            try next.appendHistory(page, after: after)
            observation = next; historyAfter = after; historyLoaded = true; error = nil
        } catch {
            guard !Task.isCancelled else { return }
            self.report(error)
        }
    }
    public func loadArtifact(_ id: String) async {
        let key = id.lowercased()
        guard !loadedArtifacts.contains(where: { $0.id == key }) else { return }
        do {
            let artifact = try await rest.artifact(jobID: jobID, artifactID: id)
            guard !Task.isCancelled, !loadedArtifacts.contains(where: { $0.id == key }) else { return }
            if loadedArtifacts.count == 16 { loadedArtifacts.removeFirst() }
            loadedArtifacts.append(.init(id: key, value: artifact)); error = nil
        } catch {
            guard !Task.isCancelled else { return }
            self.report(error)
        }
    }
    public func consumeFrame(_ data: Data, id: String?, generation: Int) throws {
        guard generation == connectionGeneration, !Task.isCancelled else { throw CancellationError() }
        _ = try observation.consume(data, eventID: id)
    }
    public func attach() {
        observers += 1
        if observers == 1 { resume() }
    }
    public func detach() {
        observers = max(0, observers - 1)
        if observers == 0 { suspend() }
    }
    public func suspend() { connectionGeneration += 1; connection?.cancel(); connection = nil; observation.disconnected() }
    public func resume() {
        guard observers > 0, connection == nil else { return }
        connectionGeneration += 1
        let generation = connectionGeneration
        connection = Task { [weak self] in
            guard let self else { return }
            await self.refresh()
            guard generation == self.connectionGeneration, !Task.isCancelled else { return }
            await self.checkRequests()
            guard generation == self.connectionGeneration, !Task.isCancelled else { return }
            do {
                try await self.observer.watch(session: self.rest.session, deviceID: self.journal.deviceID, jobID: self.jobID, after: self.observation.watermark) { [weak self] data, id in
                    try await self?.consumeFrame(data, id: id, generation: generation)
                }
            } catch is CancellationError { }
            catch { self.report(error) }
            guard generation == self.connectionGeneration else { return }
            self.observation.disconnected(); self.connection = nil
        }
    }
    private func report(_ error: any Error) {
        guard !Task.isCancelled else { return }
        self.error = JobPresentation.failure(error)
        if error as? CrewFailure == .unauthenticated { authenticationFailed() }
    }
    private func reloadRequests() async {
        requests = await journal.allEntries().filter { $0.target.jobID == jobID }
    }
}
