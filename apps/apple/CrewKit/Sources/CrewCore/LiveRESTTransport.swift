import Foundation
import HTTPTypes
import OpenAPIRuntime
import OpenAPIURLSession
#if canImport(FoundationNetworking)
import FoundationNetworking
#endif

/// Private request sessions keep cancellation and redirect policy local to one REST call.
/// Auth, byte limits and public error mapping belong to the outer NativeTransport.
public struct LiveRESTTransport: ClientTransport {
    public init() {}

    public func send(
        _ request: HTTPRequest,
        body: HTTPBody?,
        baseURL: URL,
        operationID: String
    ) async throws -> (HTTPResponse, HTTPBody?) {
        #if canImport(Darwin)
        try Task.checkCancellation()
        let configuration = URLSessionConfiguration.ephemeral
        configuration.httpShouldSetCookies = false
        configuration.httpCookieStorage = nil
        configuration.urlCredentialStorage = nil
        configuration.urlCache = nil
        configuration.requestCachePolicy = .reloadIgnoringLocalCacheData
        configuration.timeoutIntervalForRequest = 25
        configuration.timeoutIntervalForResource = 60
        let session = URLSession(configuration: configuration, delegate: RefuseRESTRedirects(), delegateQueue: nil)
        let lifetime = RESTSessionLifetime(session)
        do {
            let official = URLSessionTransport(configuration: .init(
                session: session, httpBodyProcessingMode: .platformDefault
            ))
            let (response, responseBody) = try await withTaskCancellationHandler {
                try await official.send(request, body: body, baseURL: baseURL, operationID: operationID)
            } onCancel: {
                lifetime.close()
            }
            try Task.checkCancellation()
            guard let responseBody else {
                lifetime.close()
                return (response, nil)
            }
            return (response, HTTPBody(
                SessionClosingBody(body: responseBody, lifetime: lifetime),
                length: responseBody.length,
                iterationBehavior: .single
            ))
        } catch {
            lifetime.close()
            if Task.isCancelled { throw CancellationError() }
            throw error
        }
        #else
        // The pinned URLSessionTransport buffers full responses on Linux before
        // the outer byte limit can run. Portable tests inject a bounded fixture.
        throw CrewFailure.unsupportedPlatform
        #endif
    }
}

private final class RefuseRESTRedirects: NSObject, URLSessionTaskDelegate, Sendable {
    func urlSession(
        _ session: URLSession,
        task: URLSessionTask,
        willPerformHTTPRedirection response: HTTPURLResponse,
        newRequest request: URLRequest,
        completionHandler: @escaping @Sendable (URLRequest?) -> Void
    ) { completionHandler(nil) }
}

private final class RESTSessionLifetime: Sendable {
    private let session: URLSession

    init(_ session: URLSession) { self.session = session }

    func close() { session.invalidateAndCancel() }

    deinit { close() }
}

private struct SessionClosingBody: AsyncSequence, Sendable {
    typealias Element = HTTPBody.ByteChunk
    let body: HTTPBody
    let lifetime: RESTSessionLifetime

    func makeAsyncIterator() -> Iterator { Iterator(body: body.makeAsyncIterator(), lifetime: lifetime) }

    struct Iterator: AsyncIteratorProtocol {
        var body: HTTPBody.AsyncIterator
        let lifetime: RESTSessionLifetime

        mutating func next() async throws -> HTTPBody.ByteChunk? {
            let lifetime = self.lifetime
            do {
                return try await withTaskCancellationHandler {
                    try Task.checkCancellation()
                    let chunk = try await body.next()
                    if chunk == nil { lifetime.close() }
                    return chunk
                } onCancel: {
                    lifetime.close()
                }
            } catch {
                lifetime.close()
                if Task.isCancelled { throw CancellationError() }
                throw error
            }
        }
    }
}
