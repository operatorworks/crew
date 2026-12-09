import CrewAPI

public struct RecoveryScopeFields: Sendable {
    public enum Kind: Sendable, Equatable { case runtime, publication }
    public let kind: Kind
    public let artifactId: String
    public let scopeDigest: String
    public let preview: String
    public let originalBytes: Int
    public let truncated: Bool

    public init?(_ value: Components.Schemas.LinkedScopeOffer) {
        switch value {
        case .case1: return nil
        case .case2(let scope):
            kind = .runtime; artifactId = scope.artifactId; scopeDigest = scope.scopeDigest
            preview = scope.preview; originalBytes = scope.originalBytes; truncated = scope.truncated
        case .case3(let scope):
            kind = .publication; artifactId = scope.artifactId; scopeDigest = scope.scopeDigest
            preview = scope.preview; originalBytes = scope.originalBytes; truncated = scope.truncated
        }
    }
}
