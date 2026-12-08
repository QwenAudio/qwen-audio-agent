import Capacitor
import CryptoKit
import Foundation
import Security

final class GatewayBridgeController: CAPBridgeViewController {
    override func capacitorDidLoad() {
        bridge?.registerPluginInstance(LanTlsPlugin())
    }
}

private final class LanSessionDelegate: NSObject, URLSessionWebSocketDelegate {
    let host: String
    let fingerprint: String
    var opened: (() -> Void)?
    var closed: ((Int) -> Void)?

    init(host: String, fingerprint: String) {
        self.host = host
        self.fingerprint = fingerprint
    }

    func urlSession(_ session: URLSession, didReceive challenge: URLAuthenticationChallenge,
                    completionHandler: @escaping (URLSession.AuthChallengeDisposition, URLCredential?) -> Void) {
        let space = challenge.protectionSpace
        guard space.authenticationMethod == NSURLAuthenticationMethodServerTrust,
              space.host == host, let trust = space.serverTrust,
              let chain = SecTrustCopyCertificateChain(trust) as? [SecCertificate],
              let leaf = chain.first else {
            completionHandler(.cancelAuthenticationChallenge, nil)
            return
        }
        let digest = SHA256.hash(data: SecCertificateCopyData(leaf) as Data)
        guard digest.map({ String(format: "%02x", $0) }).joined() == fingerprint,
              SecTrustSetPolicies(trust, SecPolicyCreateSSL(true, host as CFString)) == errSecSuccess,
              SecTrustSetAnchorCertificates(trust, [leaf] as CFArray) == errSecSuccess,
              SecTrustSetAnchorCertificatesOnly(trust, true) == errSecSuccess,
              SecTrustEvaluateWithError(trust, nil) else {
            completionHandler(.cancelAuthenticationChallenge, nil)
            return
        }
        completionHandler(.useCredential, URLCredential(trust: trust))
    }

    func urlSession(_ session: URLSession, task: URLSessionTask,
                    willPerformHTTPRedirection response: HTTPURLResponse, newRequest request: URLRequest,
                    completionHandler: @escaping (URLRequest?) -> Void) { completionHandler(nil) }

    func urlSession(_ session: URLSession, webSocketTask: URLSessionWebSocketTask,
                    didOpenWithProtocol protocol: String?) { opened?() }

    func urlSession(_ session: URLSession, webSocketTask: URLSessionWebSocketTask,
                    didCloseWith closeCode: URLSessionWebSocketTask.CloseCode, reason: Data?) {
        closed?(closeCode.rawValue)
    }
}

@objc(LanTlsPlugin)
final class LanTlsPlugin: CAPPlugin, CAPBridgedPlugin {
    let identifier = "LanTlsPlugin"
    let jsName = "LanTls"
    let pluginMethods: [CAPPluginMethod] = ["request", "open", "send", "close"].map {
        CAPPluginMethod(name: $0, returnType: CAPPluginReturnPromise)
    }

    // Socket mutations, delegate events and JS operations are serialized on main.
    private var sockets: [String: (URLSession, URLSessionWebSocketTask)] = [:]

    private func endpoint(_ call: CAPPluginCall, scheme: String) -> (URL, LanSessionDelegate)? {
        guard let raw = call.getString("url"), let url = URL(string: raw),
              url.scheme == scheme, let host = url.host, url.user == nil, url.password == nil,
              let fp = call.getString("fingerprint"),
              fp.range(of: "^[a-f0-9]{64}$", options: .regularExpression) != nil else {
            call.reject("Invalid secure Gateway endpoint")
            return nil
        }
        return (url, LanSessionDelegate(host: host, fingerprint: fp))
    }

    private func session(_ delegate: LanSessionDelegate, httpRequest: Bool = false) -> URLSession {
        let config = URLSessionConfiguration.ephemeral
        config.httpShouldSetCookies = false
        config.urlCache = nil
        config.urlCredentialStorage = nil
        if httpRequest {
            // The first LAN request must survive the local-network permission
            // prompt, but denying/ignoring it must not leave pairing busy forever.
            config.waitsForConnectivity = true
            config.timeoutIntervalForRequest = 10
            config.timeoutIntervalForResource = 30
        }
        return URLSession(configuration: config, delegate: delegate, delegateQueue: .main)
    }

    @objc func request(_ call: CAPPluginCall) {
        guard let (url, delegate) = endpoint(call, scheme: "https") else { return }
        var request = URLRequest(url: url)
        request.httpMethod = call.getString("method") ?? "GET"
        request.allHTTPHeaderFields = call.getObject("headers") as? [String: String]
        request.httpBody = call.getString("body")?.data(using: .utf8)
        let client = session(delegate, httpRequest: true)
        client.dataTask(with: request) { data, response, error in
            defer { client.finishTasksAndInvalidate() }
            guard error == nil, let response = response as? HTTPURLResponse else {
                let code = (error as? URLError)?.code
                let message = code == .timedOut || code == .notConnectedToInternet
                    ? "无法连接局域网 Gateway，请允许本地网络访问并确认电脑在线，然后重试连接"
                    : "LAN HTTPS connection failed"
                call.reject(message, nil, error)
                return
            }
            call.resolve(["status": response.statusCode,
                          "headers": response.allHeaderFields as? [String: String] ?? [:],
                          "body": String(decoding: data ?? Data(), as: UTF8.self)])
        }.resume()
    }

    @objc func open(_ call: CAPPluginCall) {
        guard let (url, delegate) = endpoint(call, scheme: "wss") else { return }
        guard let id = call.getString("id") else { call.reject("Missing socket ID"); return }
        DispatchQueue.main.async {
            let client = self.session(delegate)
            let socket = client.webSocketTask(with: url, protocols: call.getArray("protocols", String.self) ?? [])
            self.sockets[id] = (client, socket)
            delegate.opened = { [weak self] in
                self?.notifyListeners("socketEvent", data: ["id": id, "type": "open"])
            }
            delegate.closed = { [weak self] code in self?.finish(id, code: code) }
            socket.resume()
            self.receive(id, socket)
            call.resolve()
        }
    }

    private func receive(_ id: String, _ socket: URLSessionWebSocketTask) {
        socket.receive { [weak self] result in
            DispatchQueue.main.async {
                guard let self = self, self.sockets[id] != nil else { return }
                switch result {
                case .success(.string(let text)):
                    self.notifyListeners("socketEvent", data: ["id": id, "type": "message", "text": text])
                    self.receive(id, socket)
                default:
                    let code = socket.closeCode.rawValue
                    self.finish(id, code: code == 0 ? 1006 : code)
                }
            }
        }
    }

    private func finish(_ id: String, code: Int) {
        guard let (session, _) = sockets.removeValue(forKey: id) else { return }
        session.invalidateAndCancel()
        notifyListeners("socketEvent", data: ["id": id, "type": "close", "code": code])
    }

    @objc func send(_ call: CAPPluginCall) {
        DispatchQueue.main.async {
            guard let (_, socket) = self.sockets[call.getString("id") ?? ""],
                  let text = call.getString("text") else { call.reject("Socket is closed"); return }
            socket.send(.string(text)) { error in
                if let error = error { call.reject("LAN send failed", nil, error) }
                else { call.resolve() }
            }
        }
    }

    @objc func close(_ call: CAPPluginCall) {
        DispatchQueue.main.async {
            self.finish(call.getString("id") ?? "", code: 1000)
            call.resolve()
        }
    }
}
