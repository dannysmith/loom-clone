#if DEBUG
    import Foundation
    import Network

    /// Debug-only HTTP bridge that lets agents and scripts inspect and drive
    /// the running app, e.g. `curl localhost:47323/state`. Compiled out of
    /// Release builds entirely, and listens on loopback only.
    ///
    /// Deliberately minimal HTTP: one request per connection, and only the
    /// request line is read (`GET /path?key=value`), so any method works.
    /// Routing lives with the state it touches, in `AppDelegate`.
    final class DebugBridge: Sendable {
        static let port: NWEndpoint.Port = 47323

        struct Request: Sendable {
            let path: String
            let query: [String: String]
        }

        struct Response: Sendable {
            let status: Int
            let body: Data
        }

        typealias Handler = @MainActor @Sendable (Request) -> Response

        private let listener: NWListener

        init(handler: @escaping Handler) throws {
            let parameters = NWParameters.tcp
            parameters.requiredLocalEndpoint = .hostPort(host: .ipv4(.loopback), port: Self.port)
            parameters.allowLocalEndpointReuse = true
            listener = try NWListener(using: parameters)

            let queue = DispatchQueue(label: "is.danny.loomclone.debug-bridge")
            listener.newConnectionHandler = { connection in
                connection.start(queue: queue)
                connection.receive(minimumIncompleteLength: 1, maximumLength: 16 * 1024) { data, _, _, _ in
                    guard let data, let request = Self.parse(data) else {
                        connection.cancel()
                        return
                    }
                    Task { @MainActor in
                        let response = handler(request)
                        connection.send(content: Self.encode(response), completion: .contentProcessed { _ in
                            connection.cancel()
                        })
                    }
                }
            }
            listener.stateUpdateHandler = { state in
                if case let .failed(error) = state {
                    Log.app.log("Debug bridge failed: \(error)")
                }
            }
            listener.start(queue: queue)
            Log.app.log("Debug bridge listening on 127.0.0.1:\(Self.port.rawValue)")
        }

        deinit {
            listener.cancel()
        }

        private static func parse(_ data: Data) -> Request? {
            guard let line = String(data: data, encoding: .utf8)?.split(separator: "\r\n").first else { return nil }
            let parts = line.split(separator: " ")
            guard parts.count >= 2, let url = URLComponents(string: "http://localhost\(parts[1])") else { return nil }
            let query = (url.queryItems ?? []).reduce(into: [String: String]()) { $0[$1.name] = $1.value ?? "" }
            return Request(path: url.path, query: query)
        }

        private static func encode(_ response: Response) -> Data {
            let reason = response.status == 200 ? "OK" : "Error"
            let head = "HTTP/1.1 \(response.status) \(reason)\r\n"
                + "Content-Type: application/json\r\n"
                + "Content-Length: \(response.body.count)\r\n"
                + "Connection: close\r\n\r\n"
            return Data(head.utf8) + response.body
        }
    }
#endif
