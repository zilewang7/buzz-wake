import AppKit
import ApplicationServices
import Foundation

struct Target {
    let bundleID: String
    let executable: String
}

let targets = [
    Target(bundleID: "xyz.block.buzz.app", executable: "buzz-desktop"),
]

let pollInterval: TimeInterval = 2
let closeConfirmationPeriod: TimeInterval = 6
var hasSeenWindow: [String: Bool] = [:]
var windowlessSince: [String: Date] = [:]

func hasWindow(pid: pid_t) -> Bool? {
    let application = AXUIElementCreateApplication(pid)
    var value: CFTypeRef?
    let result = AXUIElementCopyAttributeValue(application, kAXWindowsAttribute as CFString, &value)
    guard result == .success, let windows = value as? [AXUIElement] else {
        return nil
    }
    return !windows.isEmpty
}

func requestGracefulTermination(_ app: NSRunningApplication, target: Target) {
    if app.terminate() {
        NSLog("AppLiteMode: requested termination for %@", target.bundleID)
        return
    }

    let task = Process()
    task.executableURL = URL(fileURLWithPath: "/usr/bin/killall")
    task.arguments = ["-TERM", target.executable]
    try? task.run()
    task.waitUntilExit()
    NSLog("AppLiteMode: sent TERM to %@", target.bundleID)
}

func inspect() {
    let now = Date()

    for target in targets {
        let apps = NSRunningApplication.runningApplications(withBundleIdentifier: target.bundleID)
        guard let app = apps.first, !app.isTerminated else {
            hasSeenWindow[target.bundleID] = false
            windowlessSince[target.bundleID] = nil
            continue
        }

        guard let windowExists = hasWindow(pid: app.processIdentifier) else {
            windowlessSince[target.bundleID] = nil
            continue
        }

        if windowExists {
            hasSeenWindow[target.bundleID] = true
            windowlessSince[target.bundleID] = nil
            continue
        }

        guard hasSeenWindow[target.bundleID] == true else { continue }
        let since = windowlessSince[target.bundleID] ?? now
        windowlessSince[target.bundleID] = since

        if now.timeIntervalSince(since) >= closeConfirmationPeriod {
            requestGracefulTermination(app, target: target)
            hasSeenWindow[target.bundleID] = false
            windowlessSince[target.bundleID] = nil
        }
    }
}

NSLog("AppLiteMode: watcher started")
inspect()
Timer.scheduledTimer(withTimeInterval: pollInterval, repeats: true) { _ in inspect() }
RunLoop.main.run()
