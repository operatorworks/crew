import Foundation

public struct CrewEndpoint: Hashable, Sendable {
    public let url: URL
    public let allowsLoopbackFixture: Bool

    public init(_ text: String, allowLoopbackFixture: Bool = false) throws {
        guard let parts = URLComponents(string: text), let host = parts.host,
              !host.isEmpty, parts.user == nil, parts.password == nil,
              parts.query == nil, parts.fragment == nil,
              parts.path.isEmpty || parts.path == "/",
              let candidate = parts.url else { throw CrewFailure.invalidEndpoint }
        if let port = parts.port, !(1...65535).contains(port) { throw CrewFailure.invalidEndpoint }
        let loopback = ["localhost", "127.0.0.1", "::1", "[::1]"].contains(host.lowercased())
        guard parts.scheme == "https" || (allowLoopbackFixture && parts.scheme == "http" && loopback) else {
            throw CrewFailure.invalidEndpoint
        }
        url = candidate
        allowsLoopbackFixture = allowLoopbackFixture
    }

    public var identity: String { url.absoluteString.trimmingCharacters(in: CharacterSet(charactersIn: "/")) }
}
