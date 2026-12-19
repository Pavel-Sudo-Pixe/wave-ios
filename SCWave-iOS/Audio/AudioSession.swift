import AVFAudio
import Foundation

enum AudioSessionManager {
    static func setPlaybackActive(_ active: Bool) {
        let session = AVAudioSession.sharedInstance()
        do {
            try session.setCategory(
                .playback,
                mode: .default,
                options: [.allowAirPlay, .allowBluetoothA2DP]
            )
            if active {
                try session.setActive(true)
            } else {
                try session.setActive(false, options: [.notifyOthersOnDeactivation])
            }
        } catch {
            print("[SCWave] Audio session error: \(error.localizedDescription)")
        }
    }
}
