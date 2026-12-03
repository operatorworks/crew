import CrewAPI
import Foundation
import Testing
@testable import CrewCore

private struct LongJobHistoryWire: Decodable {
    struct Proof: Decodable {
        let codingRequests: Int
        let summaryRequests: Int
        let episodes: Int
        let temporalRunIds: [String]
        let nativeProcessReceipts: Int
        let workerRestarts: Int
    }
    struct Frame: Decodable { let data: String }
    struct Expiry: Decodable { let status: Int }
    let version: Int
    let jobId: String
    let proof: Proof
    let frames: [Frame]
    let pages: [Components.Schemas.JobHistoryResponse]
    let expiredCursor: Expiry
    let ownerTexts: [String]
}

@Test(.enabled(if: ProcessInfo.processInfo.environment["BIRBCREW_JOB_HISTORY_WIRE"] != nil))
func actualLongJobWireAgreesWithBothOfficialObserversAndEveryHistoryPage() throws {
    let path = try #require(ProcessInfo.processInfo.environment["BIRBCREW_JOB_HISTORY_WIRE"])
    let record = try CrewJSON.decoder().decode(LongJobHistoryWire.self, from: Data(contentsOf: URL(fileURLWithPath: path)))
    #expect(record.version == 1)
    #expect(record.proof.codingRequests >= 301)
    #expect(record.proof.summaryRequests == record.proof.episodes - 1)
    #expect(Set(record.proof.temporalRunIds).count >= 3)
    #expect(record.proof.nativeProcessReceipts == record.proof.codingRequests + record.proof.summaryRequests)
    #expect(record.proof.workerRestarts == 1)
    #expect(record.expiredCursor.status == 410)
    #expect(record.frames.count == 3)
    var reducer = try JobObservationReducer(jobID: record.jobId)
    for frame in record.frames { _ = try reducer.consume(Data(frame.data.utf8), eventID: nil) }
    let final = try #require(reducer.snapshot)
    #expect(final.job.desired == .stopped)
    var after = 0
    var owners: [Data] = []
    var models = 0
    for page in record.pages {
        if reducer.history.count + page.events.count > 1_000 { try reducer.beginHistory(after: after) }
        try reducer.appendHistory(page, after: after)
        for event in page.events {
            if case .case1(let message) = event.payload {
                if event.provenance == .owner { owners.append(Data(message.text.utf8)) }
                if event.provenance == .model { models += 1 }
            }
        }
        after = page.events.last?.sequence ?? after
        #expect(page.next == nil || page.next == after)
        #expect(reducer.history.count <= 1_000)
    }
    #expect(owners == record.ownerTexts.map { Data($0.utf8) })
    #expect(owners.count == record.proof.codingRequests)
    #expect(models == record.proof.codingRequests)
    #expect(after == final.cursor)
    #expect(reducer.watermark == final.cursor)
}
