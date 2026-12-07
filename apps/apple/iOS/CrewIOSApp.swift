import SwiftUI

@main struct CrewIOSApp: App {
    @UIApplicationDelegateAdaptor(CrewAppDelegate.self) private var delegate
    @State private var application = CrewApplication()
    @Environment(\.scenePhase) private var phase
    var body: some Scene {
        WindowGroup { CrewApplicationView(application: application) }
            .onChange(of: phase) { _, value in
                if value == .background { Task { await application.background() } }
                else if value == .active { Task { await application.foreground() } }
            }
    }
}
