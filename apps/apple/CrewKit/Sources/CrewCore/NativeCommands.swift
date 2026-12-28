import CrewAPI

/// Connects deliberate owner actions to persistence. Reconciliation is GET-only.
public actor NativeCommands {
    private let journal: CommandJournal
    private let rest: NativeREST
    private var dispatching = Set<String>()
    public init(journal: CommandJournal, rest: NativeREST) { self.journal = journal; self.rest = rest }

    public func sendExplicitly(commandID: String) async throws -> JournalAcknowledgement {
        guard journal.server == rest.session.endpoint.identity else { throw CrewFailure.conflict }
        guard dispatching.insert(commandID).inserted else { throw CrewFailure.conflict }
        defer { dispatching.remove(commandID) }
        let entry: JournalEntry
        do { entry = try await journal.beginExplicitDispatch(commandID: commandID) }
        catch let failure as CrewFailure { throw failure }
        catch { throw CrewFailure.unavailable }
        let receipt: JournalAcknowledgement
        do { receipt = try await rest.dispatch(entry, deviceID: journal.deviceID) }
        catch CrewFailure.selectedModelUnavailable {
            try await journal.removeRejectedCreation(commandID: commandID)
            throw CrewFailure.selectedModelUnavailable
        }
        do { try await journal.acknowledge(receipt, commandID: commandID) }
        catch { throw CrewFailure.unknownOutcome }
        return receipt
    }
    public func reconcile() async throws {
        guard journal.server == rest.session.endpoint.identity else { throw CrewFailure.conflict }
        for entry in await journal.reconciliationCandidates() {
            guard let receipt = try await rest.receipt(for: entry, deviceID: journal.deviceID) else { continue }
            do { try await journal.acknowledge(receipt) }
            catch { throw CrewFailure.unavailable }
        }
    }
}
