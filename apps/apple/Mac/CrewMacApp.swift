import SwiftUI

@main struct CrewMacApp: App {
    @NSApplicationDelegateAdaptor(CrewAppDelegate.self) private var delegate
    @State private var application = CrewApplication()
    @Environment(\.scenePhase) private var phase
    var body: some Scene {
        WindowGroup { CrewApplicationView(application: application).frame(minWidth: 700, minHeight: 600) }
            .defaultSize(width: 1100, height: 780)
            .commands { SidebarCommands() }
            .onChange(of: phase) { _, value in
                if value == .background { Task { await application.background() } }
                else if value == .active { Task { await application.foreground() } }
            }
    }
}
