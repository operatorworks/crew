import CrewAPI
import Foundation

public enum CrewFailure: Error, Equatable, Sendable {
    case invalidEndpoint, invalidInput, invalidResponse, unsupportedPlatform
    case unauthenticated, unavailable, unknownOutcome, conflict, capacity, notFound, cursorExpired
}
