import Foundation

struct SoundCloudAPI {
    func request(
        method: String,
        path: String,
        paramsJSON: String,
        bodyJSON: String
    ) async throws -> (status: Int, body: String) {
        guard let paramsData = paramsJSON.data(using: .utf8),
              let params = try JSONSerialization.jsonObject(with: paramsData) as? [String: Any] else {
            throw SoundCloudAPIError.invalidParameters
        }

        let rawURL = path.hasPrefix("http") ? path : "https://api-v2.soundcloud.com" + path
        guard var components = URLComponents(string: rawURL) else {
            throw SoundCloudAPIError.invalidURL
        }

        let authorization = params["Authorization"] as? String
        let queryItems = params
            .filter { $0.key != "Authorization" }
            .map { URLQueryItem(name: $0.key, value: Self.queryValue($0.value)) }

        if !queryItems.isEmpty {
            components.queryItems = (components.queryItems ?? []) + queryItems
        }
        guard let url = components.url else { throw SoundCloudAPIError.invalidURL }

        var request = URLRequest(url: url)
        request.httpMethod = method.uppercased()
        request.timeoutInterval = 25
        request.setValue("Mozilla/5.0 SCWave-iOS/1.0", forHTTPHeaderField: "User-Agent")
        request.setValue("application/json", forHTTPHeaderField: "Accept")

        if let authorization, !authorization.isEmpty {
            request.setValue(authorization, forHTTPHeaderField: "Authorization")
        }
        if ["POST", "PUT"].contains(method.uppercased()), bodyJSON != "null", !bodyJSON.isEmpty {
            request.httpBody = bodyJSON.data(using: .utf8)
            request.setValue("application/json; charset=utf-8", forHTTPHeaderField: "Content-Type")
        }

        let (data, response) = try await URLSession.shared.data(for: request)
        return (
            (response as? HTTPURLResponse)?.statusCode ?? 0,
            String(data: data, encoding: .utf8) ?? ""
        )
    }

    func discoverClientID() async throws -> String {
        var homeRequest = URLRequest(url: URL(string: "https://soundcloud.com/")!)
        homeRequest.setValue("Mozilla/5.0", forHTTPHeaderField: "User-Agent")
        let (homeData, _) = try await URLSession.shared.data(for: homeRequest)
        let homeHTML = String(data: homeData, encoding: .utf8) ?? ""

        let assetRegex = try NSRegularExpression(
            pattern: #"src="(https://a-v2\.sndcdn\.com/assets/[^"]+\.js)""#
        )
        let htmlRange = NSRange(homeHTML.startIndex..., in: homeHTML)
        let assets = assetRegex.matches(in: homeHTML, range: htmlRange).compactMap { match -> String? in
            guard let range = Range(match.range(at: 1), in: homeHTML) else { return nil }
            return String(homeHTML[range])
        }

        let clientRegex = try NSRegularExpression(
            pattern: #"client_id\s*[:=]\s*"([A-Za-z0-9]{32})""#
        )

        for asset in assets.reversed() {
            guard let url = URL(string: asset) else { continue }
            do {
                let (data, _) = try await URLSession.shared.data(from: url)
                let script = String(data: data, encoding: .utf8) ?? ""
                let range = NSRange(script.startIndex..., in: script)
                if let match = clientRegex.firstMatch(in: script, range: range),
                   let capture = Range(match.range(at: 1), in: script) {
                    return String(script[capture])
                }
            } catch {
                continue
            }
        }

        throw SoundCloudAPIError.clientIDNotFound
    }

    private static func queryValue(_ value: Any) -> String {
        if let string = value as? String { return string }
        if let number = value as? NSNumber { return number.stringValue }
        if let data = try? JSONSerialization.data(withJSONObject: value, options: [.fragmentsAllowed]) {
            return String(data: data, encoding: .utf8) ?? ""
        }
        return String(describing: value)
    }
}

enum SoundCloudAPIError: LocalizedError {
    case invalidParameters
    case invalidURL
    case clientIDNotFound

    var errorDescription: String? {
        switch self {
        case .invalidParameters: return "Invalid request parameters"
        case .invalidURL: return "Invalid SoundCloud API URL"
        case .clientIDNotFound: return "SoundCloud client_id was not found"
        }
    }
}
