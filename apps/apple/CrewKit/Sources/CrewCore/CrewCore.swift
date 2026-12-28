import CrewAPI
import Foundation

public enum CrewFailure: Error, Equatable, Sendable {
    case invalidEndpoint, invalidInput, invalidResponse, unsupportedPlatform
    case providerConfigurationUnavailable, unauthenticated, unavailable, unknownOutcome, invitationOutcomeUnknown, conflict, capacity, notFound, cursorExpired
}
