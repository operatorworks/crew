import CrewCore
import Foundation
import UserNotifications
#if os(macOS)
import AppKit
#else
import UIKit
#endif

@MainActor final class CrewPushNotifications: NSObject, UNUserNotificationCenterDelegate {
    static let shared = CrewPushNotifications()
    private weak var workspace: CrewWorkspace?
    private var preferences: UserDefaults?
    private var token: Data?
    private var pendingHint: NotificationHint?
    private var deliveryTask: Task<Void, Never>?

    func configure(workspace: CrewWorkspace, preferences: UserDefaults) {
        self.workspace = workspace; self.preferences = preferences
        UNUserNotificationCenter.current().delegate = self
        workspace.authorizeNotifications = { [weak self] in await self?.authorize() }
        workspace.optOutOfNotifications = { [weak self] in await self?.optOut() }
    }
    private var enabled: Bool { preferences?.object(forKey: "crew.push.enabled") as? Bool ?? true }
    func synchronize() async {
        guard let workspace, workspace.phase == .connected else { return }
        if let hint = pendingHint { pendingHint = nil; await workspace.openNotification(hint) }
        guard workspace.phase == .connected else { return }
        if !enabled { await optOut(); return }
        let settings = await UNUserNotificationCenter.current().notificationSettings()
        switch settings.authorizationStatus {
        case .authorized, .provisional:
            workspace.setPushDelivery(.registering); registerWithApple()
        case .denied:
            await optOut(remember: false); workspace.setPushDelivery(.denied)
        default: workspace.setPushDelivery(.notEnabled)
        }
    }
    private func authorize() async {
        guard let workspace else { return }
        do {
            let granted = try await UNUserNotificationCenter.current().requestAuthorization(options: [.alert, .sound])
            guard granted else { await optOut(remember: false); workspace.setPushDelivery(.denied); return }
            preferences?.set(true, forKey: "crew.push.enabled")
            await synchronize()
        } catch { workspace.setPushDelivery(.unavailable) }
    }
    private func optOut(remember: Bool = true) async {
        if remember { preferences?.set(false, forKey: "crew.push.enabled") }
        token = nil
        #if os(macOS)
        NSApplication.shared.unregisterForRemoteNotifications()
        #else
        UIApplication.shared.unregisterForRemoteNotifications()
        #endif
        let task = enqueue { [weak self] in await self?.workspace?.unregisterPush() }
        await task.value
    }
    private func registerWithApple() {
        #if os(macOS)
        NSApplication.shared.registerForRemoteNotifications()
        #else
        UIApplication.shared.registerForRemoteNotifications()
        #endif
    }
    func registered(_ token: Data) {
        // Memory only. Every launch asks Apple again; no token is cached on disk.
        self.token = token
        _ = enqueue { [weak self] in
            guard let self, self.token == token, self.enabled,
                  let workspace = self.workspace, workspace.phase == .connected,
                  let environment = Bundle.main.object(forInfoDictionaryKey: "CrewAPNSEnvironment") as? String,
                  ["development", "production"].contains(environment),
                  let topic = Bundle.main.bundleIdentifier else { return }
            await workspace.registerPush(token: token, topic: topic, environment: environment == "development" ? "sandbox" : "production")
        }
    }
    func registrationFailed() { workspace?.setPushDelivery(.unavailable) }
    private func enqueue(_ action: @escaping @MainActor @Sendable () async -> Void) -> Task<Void, Never> {
        let previous = deliveryTask
        let task = Task { await previous?.value; await action() }
        deliveryTask = task
        return task
    }
    nonisolated func userNotificationCenter(_ center: UNUserNotificationCenter, didReceive response: UNNotificationResponse) async {
        guard response.actionIdentifier == UNNotificationDefaultActionIdentifier,
              let object = response.notification.request.content.userInfo["crew"],
              let data = try? JSONSerialization.data(withJSONObject: object),
              let hint = try? NotificationHint(data: data) else { return }
        await receive(hint)
    }
    private func receive(_ hint: NotificationHint) async {
        guard let workspace, workspace.phase == .connected else { pendingHint = hint; return }
        await workspace.openNotification(hint)
    }
    nonisolated func userNotificationCenter(_ center: UNUserNotificationCenter, willPresent notification: UNNotification) async -> UNNotificationPresentationOptions {
        Task { [weak self] in await self?.refreshInbox() }
        return [.banner, .sound]
    }
    private func refreshInbox() async { await workspace?.refreshNotifications() }
}

#if os(macOS)
@MainActor final class CrewAppDelegate: NSObject, NSApplicationDelegate {
    func applicationDidFinishLaunching(_ notification: Notification) { UNUserNotificationCenter.current().delegate = CrewPushNotifications.shared }
    func application(_ application: NSApplication, didRegisterForRemoteNotificationsWithDeviceToken deviceToken: Data) { CrewPushNotifications.shared.registered(deviceToken) }
    func application(_ application: NSApplication, didFailToRegisterForRemoteNotificationsWithError error: any Error) { CrewPushNotifications.shared.registrationFailed() }
}
#else
@MainActor final class CrewAppDelegate: NSObject, UIApplicationDelegate {
    func application(_ application: UIApplication, didFinishLaunchingWithOptions options: [UIApplication.LaunchOptionsKey: Any]? = nil) -> Bool {
        UNUserNotificationCenter.current().delegate = CrewPushNotifications.shared; return true
    }
    func application(_ application: UIApplication, didRegisterForRemoteNotificationsWithDeviceToken deviceToken: Data) { CrewPushNotifications.shared.registered(deviceToken) }
    func application(_ application: UIApplication, didFailToRegisterForRemoteNotificationsWithError error: any Error) { CrewPushNotifications.shared.registrationFailed() }
}
#endif
