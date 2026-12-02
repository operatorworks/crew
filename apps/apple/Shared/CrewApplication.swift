import CrewCore
import Foundation
import CrewViews
import Observation
import SwiftUI

@MainActor @Observable final class CrewApplication {
    private(set) var workspace: CrewWorkspace?
    private(set) var error: String?
    private(set) var preview = false
    private(set) var preferences = UserDefaults.standard
    private var started = false
    init() {
        do {
            #if DEBUG
            if let index = CommandLine.arguments.firstIndex(of: "--crew-fixture"), CommandLine.arguments.indices.contains(index + 1) {
                let scenario = CommandLine.arguments[index + 1]
                guard let url = Bundle.main.url(forResource: "native", withExtension: "json") else { throw CrewFailure.invalidInput }
                let rawSession = ProcessInfo.processInfo.environment["CREW_PREVIEW_SESSION"] ?? UUID().uuidString
                guard let session = UUID(uuidString: rawSession), let defaults = UserDefaults(suiteName: "com.birbcrew.preview." + session.uuidString) else { throw CrewFailure.invalidInput }
                preferences = defaults
                workspace = try PreviewConnection.make(data: Data(contentsOf: url), scenario: scenario,
                    directory: FileManager.default.temporaryDirectory.appending(path: "crew-preview-" + session.uuidString))
                preview = true
                return
            }
            #endif
            guard let support = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask).first else { throw CrewFailure.unavailable }
            workspace = CrewWorkspace(vault: KeychainCredentialVault(), directory: support.appending(path: "Crew/Commands"))
        } catch { self.error = JobPresentation.failure(error) }
    }
    func launch() async {
        guard !started else { return }; started = true
        let address = preview ? "https://crew.example" : preferences.string(forKey: "crew.server")
        if let address { await workspace?.connect(address) }
    }
    func background() async { await workspace?.flushDrafts(); workspace?.suspend() }
    func foreground() async { await workspace?.refresh(); workspace?.resume() }
}

struct CrewApplicationView: View {
    @Bindable var application: CrewApplication
    var body: some View {
        VStack(spacing: 0) {
            if application.preview { Text("Preview data · no server connected").font(.caption).padding(6).frame(maxWidth: .infinity).background(Color.accentColor.opacity(0.15)).accessibilityIdentifier("preview-banner") }
            if let workspace = application.workspace { CrewRootView(workspace: workspace, preferences: application.preferences) }
            else { ContentUnavailableView("Unable to start Crew", systemImage: "exclamationmark.triangle", description: Text(verbatim: application.error ?? "Check your device and try again.")) }
        }.task { await application.launch() }
    }
}
