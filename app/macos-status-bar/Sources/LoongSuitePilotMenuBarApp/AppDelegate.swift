import AppKit

final class AppDelegate: NSObject, NSApplicationDelegate {
    private var statusBarController: StatusBarController?

    func applicationDidFinishLaunching(_ notification: Notification) {
        StatusBarLogger.info("application did finish launching")
        NSApp.setActivationPolicy(.accessory)
        statusBarController = StatusBarController()
        StatusBarLogger.info("status bar controller initialized")
        #if ARCHIVE_PREVIEW
        statusBarController?.openArchive()
        #else
        if CommandLine.arguments.contains("--archive") {
            statusBarController?.openArchive()
        } else if CommandLine.arguments.contains("--panel") {
            statusBarController?.openPanel()
        }
        #endif
    }

    func applicationShouldHandleReopen(_ sender: NSApplication, hasVisibleWindows flag: Bool) -> Bool {
        statusBarController?.openArchive()
        return true
    }

    func applicationWillTerminate(_ notification: Notification) {
        StatusBarLogger.info("application will terminate")
        statusBarController?.teardown()
    }
}
