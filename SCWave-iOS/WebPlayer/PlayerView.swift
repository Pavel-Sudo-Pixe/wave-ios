import SwiftUI
import UIKit
import WebKit

struct PlayerView: UIViewRepresentable {
    func makeCoordinator() -> Coordinator { Coordinator() }

    func makeUIView(context: Context) -> WKWebView {
        let controller = WKUserContentController()
        controller.add(context.coordinator.bridgeHandler, name: "scwave")
        controller.addUserScript(
            WKUserScript(
                source: Self.bridgeJavaScript,
                injectionTime: .atDocumentStart,
                forMainFrameOnly: true
            )
        )

        let configuration = WKWebViewConfiguration()
        configuration.userContentController = controller
        configuration.allowsInlineMediaPlayback = true
        configuration.mediaTypesRequiringUserActionForPlayback = []

        let webView = WKWebView(frame: .zero, configuration: configuration)
        webView.navigationDelegate = context.coordinator
        webView.uiDelegate = context.coordinator
        webView.isOpaque = false
        webView.backgroundColor = UIColor(
            red: 11.0 / 255.0,
            green: 6.0 / 255.0,
            blue: 32.0 / 255.0,
            alpha: 1
        )
        webView.scrollView.backgroundColor = webView.backgroundColor
        webView.scrollView.contentInsetAdjustmentBehavior = .never
        webView.allowsBackForwardNavigationGestures = false

        context.coordinator.attach(webView)
        return webView
    }

    func updateUIView(_ webView: WKWebView, context: Context) {}

    private static let bridgeJavaScript = #"""
    (() => {
      const send = (payload) => {
        const handler = window.webkit && window.webkit.messageHandlers && window.webkit.messageHandlers.scwave;
        if (handler) handler.postMessage(payload);
      };

      window.SCBridge = {
        request: (id, httpMethod, path, paramsJSON, bodyJSON) =>
          send({ method: 'request', id, httpMethod, path, paramsJSON, bodyJSON }),
        fetchClientId: (id) => send({ method: 'fetchClientId', id }),
        getToken: (id) => send({ method: 'getToken', id }),
        startLogin: () => send({ method: 'startLogin' }),
        clearCookies: () => send({ method: 'clearCookies' }),
        updateMedia: (title, artist, artworkURL, durationMilliseconds, liked, playing) =>
          send({ method: 'updateMedia', title, artist, artworkURL, durationMilliseconds, liked, playing }),
        setViz: (enabled) => send({ method: 'setViz', enabled }),
        setLightBars: (light) => send({ method: 'setLightBars', light }),
        getInsets: () => '0,0,0,0'
      };
    })();
    """#

    final class Coordinator: NSObject, WKNavigationDelegate, WKUIDelegate {
        let bridgeHandler = BridgeHandler()
        private weak var webView: WKWebView?
        private var loginMode = false
        private var loginTimer: Timer?

        func attach(_ webView: WKWebView) {
            self.webView = webView
            bridgeHandler.attach(to: webView)
            bridgeHandler.onStartLogin = { [weak self] in self?.startLogin() }
            loadPlayer()
        }

        private func loadPlayer() {
            guard let url = Bundle.main.url(
                forResource: "index",
                withExtension: "html",
                subdirectory: "WebPlayer"
            ) else {
                print("[SCWave] WebPlayer/index.html was not found in the app bundle")
                return
            }
            webView?.loadFileURL(url, allowingReadAccessTo: url.deletingLastPathComponent())
        }

        private func startLogin() {
            guard let webView, let url = URL(string: "https://soundcloud.com/signin") else { return }
            loginMode = true
            loginTimer?.invalidate()
            webView.load(URLRequest(url: url))

            loginTimer = Timer.scheduledTimer(withTimeInterval: 1.2, repeats: true) { [weak self] timer in
                guard let self, let webView = self.webView else {
                    timer.invalidate()
                    return
                }
                webView.configuration.websiteDataStore.httpCookieStore.getAllCookies { cookies in
                    let hasToken = cookies.contains {
                        $0.name == "oauth_token" && $0.domain.contains("soundcloud.com")
                    }
                    if hasToken {
                        DispatchQueue.main.async {
                            if self.loginMode { self.finishLogin() }
                        }
                    }
                }
            }
        }

        private func finishLogin() {
            loginTimer?.invalidate()
            loginTimer = nil
            loginMode = false
            loadPlayer()
        }

        private func pushInsets() {
            guard let webView else { return }
            let insets = webView.safeAreaInsets
            let value = String(
                format: "%.2f,%.2f,%.2f,%.2f",
                insets.top, insets.bottom, insets.left, insets.right
            )
            webView.evaluateJavaScript(
                "window.__insets && window.__insets('\(value)');",
                completionHandler: nil
            )
        }

        func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
            guard !loginMode else { return }
            DispatchQueue.main.asyncAfter(deadline: .now() + 0.25) { [weak self] in
                self?.pushInsets()
            }
        }

        func webView(
            _ webView: WKWebView,
            didFail navigation: WKNavigation!,
            withError error: Error
        ) {
            print("[SCWave] Navigation failed: \(error.localizedDescription)")
        }

        func webView(
            _ webView: WKWebView,
            decidePolicyFor navigationAction: WKNavigationAction,
            decisionHandler: @escaping (WKNavigationActionPolicy) -> Void
        ) {
            guard let url = navigationAction.request.url else {
                decisionHandler(.allow)
                return
            }
            if loginMode || url.isFileURL || url.scheme == "about" {
                decisionHandler(.allow)
                return
            }
            if navigationAction.targetFrame?.isMainFrame == false {
                decisionHandler(.allow)
                return
            }
            if ["http", "https"].contains(url.scheme ?? "") {
                UIApplication.shared.open(url)
                decisionHandler(.cancel)
                return
            }
            decisionHandler(.allow)
        }

        func webView(
            _ webView: WKWebView,
            createWebViewWith configuration: WKWebViewConfiguration,
            for navigationAction: WKNavigationAction,
            windowFeatures: WKWindowFeatures
        ) -> WKWebView? {
            if let url = navigationAction.request.url { UIApplication.shared.open(url) }
            return nil
        }

        func webViewWebContentProcessDidTerminate(_ webView: WKWebView) {
            if !loginMode { loadPlayer() }
        }

        deinit { loginTimer?.invalidate() }
    }
}
