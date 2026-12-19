import Foundation
import WebKit

final class SoundCloudAuth {
    private weak var webView: WKWebView?

    func attach(to webView: WKWebView) {
        self.webView = webView
    }

    func fetchOAuthToken(completion: @escaping (String) -> Void) {
        guard let cookieStore = webView?.configuration.websiteDataStore.httpCookieStore else {
            completion("")
            return
        }

        cookieStore.getAllCookies { cookies in
            let token = cookies.first {
                $0.name == "oauth_token" && $0.domain.contains("soundcloud.com")
            }?.value ?? ""
            completion(token)
        }
    }

    func clearCookies() {
        guard let cookieStore = webView?.configuration.websiteDataStore.httpCookieStore else { return }

        cookieStore.getAllCookies { cookies in
            cookies.filter { $0.domain.contains("soundcloud.com") }
                .forEach { cookieStore.delete($0) }
        }
    }
}
