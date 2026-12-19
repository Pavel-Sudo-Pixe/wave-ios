import Foundation
import MediaPlayer
import UIKit

final class NowPlayingManager {
    static let shared = NowPlayingManager()

    private var isConfigured = false
    private var commandHandler: ((String) -> Void)?
    private var currentArtworkURL: String?

    private init() {}

    func configure(commandHandler: @escaping (String) -> Void) {
        self.commandHandler = commandHandler
        guard !isConfigured else { return }
        isConfigured = true

        let center = MPRemoteCommandCenter.shared()
        center.playCommand.isEnabled = true
        center.pauseCommand.isEnabled = true
        center.togglePlayPauseCommand.isEnabled = true
        center.nextTrackCommand.isEnabled = true
        center.previousTrackCommand.isEnabled = true
        center.likeCommand.isEnabled = true

        center.playCommand.addTarget { [weak self] _ in
            self?.commandHandler?("play")
            return .success
        }
        center.pauseCommand.addTarget { [weak self] _ in
            self?.commandHandler?("pause")
            return .success
        }
        center.togglePlayPauseCommand.addTarget { [weak self] _ in
            self?.commandHandler?("playpause")
            return .success
        }
        center.nextTrackCommand.addTarget { [weak self] _ in
            self?.commandHandler?("next")
            return .success
        }
        center.previousTrackCommand.addTarget { [weak self] _ in
            self?.commandHandler?("prev")
            return .success
        }
        center.likeCommand.addTarget { [weak self] _ in
            self?.commandHandler?("like")
            return .success
        }
    }

    func update(
        title: String,
        artist: String,
        artworkURL: String,
        durationMilliseconds: Double,
        isPlaying: Bool
    ) {
        currentArtworkURL = artworkURL
        var info: [String: Any] = [
            MPMediaItemPropertyTitle: title.isEmpty ? "Неизвестный трек" : title,
            MPMediaItemPropertyArtist: artist.isEmpty ? "Неизвестный исполнитель" : artist,
            MPNowPlayingInfoPropertyPlaybackRate: isPlaying ? 1.0 : 0.0,
            MPNowPlayingInfoPropertyDefaultPlaybackRate: 1.0,
            MPNowPlayingInfoPropertyIsLiveStream: false
        ]
        if durationMilliseconds > 0 {
            info[MPMediaItemPropertyPlaybackDuration] = durationMilliseconds / 1000.0
        }
        MPNowPlayingInfoCenter.default().nowPlayingInfo = info

        guard !artworkURL.isEmpty, let url = URL(string: artworkURL) else { return }
        URLSession.shared.dataTask(with: url) { [weak self] data, _, error in
            guard error == nil,
                  let data,
                  let image = UIImage(data: data),
                  self?.currentArtworkURL == artworkURL else { return }

            let artwork = MPMediaItemArtwork(boundsSize: image.size) { _ in image }
            DispatchQueue.main.async {
                guard self?.currentArtworkURL == artworkURL else { return }
                var updated = MPNowPlayingInfoCenter.default().nowPlayingInfo ?? [:]
                updated[MPMediaItemPropertyArtwork] = artwork
                MPNowPlayingInfoCenter.default().nowPlayingInfo = updated
            }
        }.resume()
    }

    func clear() {
        currentArtworkURL = nil
        MPNowPlayingInfoCenter.default().nowPlayingInfo = nil
    }
}
