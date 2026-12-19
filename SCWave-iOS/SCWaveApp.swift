import SwiftUI

@main
struct SCWaveApp: App {
    var body: some Scene {
        WindowGroup {
            PlayerView()
                .preferredColorScheme(.dark)
                .ignoresSafeArea()
        }
    }
}
