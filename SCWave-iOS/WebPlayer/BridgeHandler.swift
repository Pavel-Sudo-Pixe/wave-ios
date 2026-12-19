import Foundation
import WebKit

final class BridgeHandler: NSObject, WKScriptMessageHandler {
    weak var webView: WKWebView?
    var onStartLogin: (() -> Void)?

    private let api = SoundCloudAPI()
    private let auth = SoundCloudAuth()

    func attach(to webView: WKWebView) {
        self.webView = webView
        auth.attach(to: webView)
        NowPlayingManager.shared.configure { [weak self] command in
            self?.sendMediaCommand(command)
        }
    }

    func userContentController(
        _ userContentController: WKUserContentController,
        didReceive message: WKScriptMessage
    ) {
        guard let payload = message.body as? [String: Any],
              let method = payload["method"] as? String else { return }

        switch method {
        case "request":
            handleAPIRequest(payload)
        case "fetchClientId":
            fetchClientID(id: payload["id"] as? String ?? "")
        case "getToken":
            auth.fetchOAuthToken { [weak self] token in
                self?.deliver(
                    id: payload["id"] as? String ?? "",
                    status: 200,
                    body: self?.makeJSONString(["token": token]) ?? #"{"token":""}"#
                )
            }
        case "startLogin":
            DispatchQueue.main.async { [weak self] in self?.onStartLogin?() }
        case "clearCookies":
            auth.clearCookies()
        case "updateMedia":
            updateMedia(payload)
        case "setViz", "setLightBars":
            // The HTML player keeps its animated visualizer fallback on iOS.
            break
        default:
            print("[SCWave Bridge] Unknown method: \(method)")
        }
    }

    private func handleAPIRequest(_ payload: [String: Any]) {
        let id = payload["id"] as? String ?? ""
        let method = payload["httpMethod"] as? String ?? "GET"
        let path = payload["path"] as? String ?? ""
        let paramsJSON = payload["paramsJSON"] as? String ?? "{}"
        let bodyJSON = payload["bodyJSON"] as? String ?? "null"

        Task {
            do {
                let result = try await api.request(
                    method: method,
                    path: path,
                    paramsJSON: paramsJSON,
                    bodyJSON: bodyJSON
                )
                deliver(id: id, status: result.status, body: result.body)
            } catch {
                deliver(id: id, status: 0, body: makeJSONString(["error": error.localizedDescription]))
            }
        }
    }

    private func fetchClientID(id: String) {
        Task {
            do {
                let clientID = try await api.discoverClientID()
                deliver(id: id, status: 200, body: makeJSONString(["client_id": clientID]))
            } catch {
                deliver(id: id, status: 500, body: makeJSONString(["error": error.localizedDescription]))
            }
        }
    }

    private func updateMedia(_ payload: [String: Any]) {
        let title = payload["title"] as? String ?? ""
        let artist = payload["artist"] as? String ?? ""
        let artworkURL = payload["artworkURL"] as? String ?? ""
        let duration = payload["durationMilliseconds"] as? Double ?? 0
        let isPlaying = payload["playing"] as? Bool ?? false

        DispatchQueue.main.async {
            AudioSessionManager.setPlaybackActive(isPlaying)
            NowPlayingManager.shared.update(
                title: title,
                artist: artist,
                artworkURL: artworkURL,
                durationMilliseconds: duration,
                isPlaying: isPlaying
            )
        }
    }

    private func sendMediaCommand(_ command: String) {
        let quoted = makeJSONString(command)
        DispatchQueue.main.async { [weak self] in
            self?.webView?.evaluateJavaScript(
                "window.__mediaCommand && window.__mediaCommand(\(quoted));",
                completionHandler: nil
            )
        }
    }

    private func deliver(id: String, status: Int, body: String) {
        let payload = makeJSONString(["status": status, "body": body])
        let quotedID = makeJSONString(id)
        DispatchQueue.main.async { [weak self] in
            self?.webView?.evaluateJavaScript(
                "window.__bridgeResult && window.__bridgeResult(\(quotedID), \(payload));",
                completionHandler: nil
            )
        }
    }

    private func makeJSONString(_ object: Any) -> String {
        guard let data = try? JSONSerialization.data(
            withJSONObject: object,
            options: [.fragmentsAllowed]
        ), let string = String(data: data, encoding: .utf8) else {
            return "null"
        }
        return string
    }
}
