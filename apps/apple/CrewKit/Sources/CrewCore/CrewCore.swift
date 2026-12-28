import CrewAPI
import Foundation

public enum CrewFailure: Error, Equatable, Sendable {
    case invalidEndpoint, selectedModelUnavailable, invalidInput, invalidResponse, unsupportedPlatform
    case unauthenticated, unavailable, unknownOutcome, invitationOutcomeUnknown, conflict, capacity, notFound, cursorExpired
}
