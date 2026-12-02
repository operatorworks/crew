import CrewAPI

/// Connects deliberate owner actions to persistence. Reconciliation is GET-only.
public actor NativeCommands {
    private let journal: CommandJournal
    private let rest: NativeREST
    private var dispatching = Set<String>()
    public init(journal: CommandJournal, rest: NativeREST) { self.journal = journal; self.rest = rest }

    public func sendExplicitly(commandID: String) async throws -> JournalAcknowledgement {
        guard dispatching.insert(commandID).inserted else { throw CrewFailure.conflict }
        defer { dispatching.remove(commandID) }
        let entry: JournalEntry
        do { entry = try await journal.beginExplicitDispatch(commandID: commandID) }
        catch let failure as CrewFailure { throw failure }
        catch { throw CrewFailure.unavailable }
        let receipt = try await rest.dispatch(entry)
        do { try await journal.acknowledge(receipt, commandID: commandID) }
        catch { throw CrewFailure.unknownOutcome }
        return receipt
    }
    public func reconcile() async throws {
        for entry in await journal.reconciliationCandidates() {
            guard let receipt = try await rest.receipt(for: entry) else { continue }
            do { try await journal.acknowledge(receipt) }
            catch { throw CrewFailure.unavailable }
        }
    }
}
