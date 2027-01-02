import AppKit
import Carbon.HIToolbox
import WebKit
import UserNotifications

@MainActor
final class Desktop: NSObject, NSApplicationDelegate, NSWindowDelegate {
    let home = URL(string:serverURL)!
    private(set) var window: NSWindow!
    private(set) var web: WKWebView!
    private weak var primary: Desktop?
    private var chatID: String?
    private var chats = [String: Desktop]()
    private var hotKeys = [EventHotKeyRef]()
    private var hotKeyHandler: EventHandlerRef?
    private var pendingCommand: String?
    private var titleObservation: NSKeyValueObservation?
    private let updater=MacUpdater()
    private var captureTask: Process?
    var downloads = [ObjectIdentifier: (working: URL, final: URL)]()
#if SMOKE_TEST
    let smoke = SmokeTest()
#endif

    func applicationDidFinishLaunching(_ notification: Notification) {
        installMenus()
        createWindow()
#if !SMOKE_TEST
        registerHotKeys()
        UNUserNotificationCenter.current().delegate = self
#endif
    }

    private func createWindow() {
        let config = WKWebViewConfiguration()
        if let primary { config.websiteDataStore = primary.web.configuration.websiteDataStore }
#if SMOKE_TEST
        config.websiteDataStore = .nonPersistent()
#endif
        let version = Bundle.main.object(forInfoDictionaryKey:"CFBundleShortVersionString") as! String
        config.applicationNameForUserAgent = "MyChatMac/" + version
        config.userContentController.add(self, name: "host")
        config.preferences.javaScriptCanOpenWindowsAutomatically = false
        web = WKWebView(frame: .zero, configuration: config)
        web.navigationDelegate = self
        web.uiDelegate = self
        web.allowsBackForwardNavigationGestures = false
        web.underPageBackgroundColor = .windowBackgroundColor

        let visible = NSScreen.main?.visibleFrame ?? NSRect(x: 0, y: 0, width: 1100, height: 760)
        let frame = NSRect(x: 0, y: 0, width: min(chatID == nil ? 1100 : 690, visible.width), height: min(760, visible.height))
        window = NSWindow(contentRect: frame, styleMask: [.titled, .resizable, .closable, .miniaturizable],
                            backing: .buffered, defer: false)
        window.title = "MyChat"
        window.contentMinSize = chatID == nil ? NSSize(width: 840, height: 560) : NSSize(width: 450, height: 500)
        titleObservation = web.observe(\.title) { [weak self] view, _ in
            self?.window.title = view.title ?? "MyChat"
        }
        window.contentView = web
        window.delegate = self
        window.isReleasedWhenClosed = false
        window.isRestorable = false
        window.center()
#if SMOKE_TEST
        window.ignoresMouseEvents = true
        window.alphaValue = 0.01
        window.orderBack(nil)
        DispatchQueue.main.asyncAfter(deadline: .now() + 40) { [weak self] in
            self?.finishTest(false, "Native test timed out")
        }
#else
        if chatID == nil { window.setFrameAutosaveName("MyChatMainWindow") }
        showWindow()
#endif
        loadHome()
    }

    private func openChat(_ id: String) {
        if let child = chats[id] {
            child.showWindow()
            child.dispatch("mychat", "focusChatWindow")
            return
        }
        let child = Desktop()
        child.primary = self
        child.chatID = id
        chats[id] = child
        child.createWindow()
    }

    private func registerHotKeys() {
        var event = EventTypeSpec(eventClass: OSType(kEventClassKeyboard), eventKind: UInt32(kEventHotKeyPressed))
        let result = InstallEventHandler(GetApplicationEventTarget(), { _, event, _ in
            var key = EventHotKeyID()
            guard let event, GetEventParameter(event, EventParamName(kEventParamDirectObject),
                EventParamType(typeEventHotKeyID), nil, numericCast(MemoryLayout<EventHotKeyID>.size), nil, &key) == noErr,
                key.signature == 0x4D594348 else { return OSStatus(eventNotHandledErr) }
            let id = Int(key.id)
            DispatchQueue.main.async {
                guard let desktop = NSApp.delegate as? Desktop else { return }
                let target = NSApp.keyWindow?.delegate as? Desktop ?? desktop
                switch id {
                case kVK_ANSI_J: target.activate("capture")
                case kVK_ANSI_O: target.activate("openChatWindow")
                case kVK_ANSI_F: desktop.activate("search")
                default: desktop.activate("focusChat")
                }
            }
            return noErr
        }, 1, &event, nil, &hotKeyHandler)
        guard result == noErr else { return }
        for code in [kVK_ANSI_M, kVK_ANSI_F, kVK_ANSI_J, kVK_ANSI_O] {
            var ref: EventHotKeyRef?
            let key = EventHotKeyID(signature: 0x4D594348, id: UInt32(code))
            if RegisterEventHotKey(UInt32(code), UInt32(cmdKey | optionKey), key,
                                   GetApplicationEventTarget(), 0, &ref) == noErr, let ref {
                hotKeys.append(ref)
            }
        }
    }

    private func activate(_ command: String) {
        showWindow()
        // Activation from another app may complete asynchronously. Keep
        // capture and window creation behind the key-window check.
        if window.isKeyWindow { dispatch("mychat", command) }
        else { pendingCommand = command }
    }

    func windowDidBecomeKey(_ notification: Notification) {
        if let command = pendingCommand {
            pendingCommand = nil
            dispatch("mychat", command)
        }
    }

    @objc func showWindow() {
        if NSApp.isHidden { NSApp.unhide(nil) }
        if window.isMiniaturized { window.deminiaturize(nil) }
        window.makeKeyAndOrderFront(nil)
        if #available(macOS 14, *) { NSApp.activate() }
        else { NSApp.activate(ignoringOtherApps: true) }
    }

    func applicationShouldHandleReopen(_ sender: NSApplication, hasVisibleWindows flag: Bool) -> Bool {
        showWindow()
        return true
    }

    func windowShouldClose(_ sender: NSWindow) -> Bool {
        if chatID != nil { return true }
        sender.orderOut(nil)
        return false
    }

    func windowWillClose(_ notification: Notification) {
        guard let chatID else { return }
        detach()
        primary?.chats.removeValue(forKey: chatID)
    }

    private func detach() {
        if let task = captureTask, task.isRunning { task.terminate() }
        web.configuration.userContentController.removeScriptMessageHandler(forName: "host")
    }

    func applicationWillTerminate(_ notification: Notification) {
        for ref in hotKeys { UnregisterEventHotKey(ref) }
        if let hotKeyHandler { RemoveEventHandler(hotKeyHandler) }
        for child in chats.values { child.detach() }
        detach()
    }

#if SMOKE_TEST
    func finishTest(_ passed: Bool, _ message: String) {
        print(message)
        exit(passed ? EXIT_SUCCESS : EXIT_FAILURE)
    }
#endif

    func loadHome() {
        var target = URLComponents(url: home, resolvingAgainstBaseURL: false)!
        if let chatID { target.fragment = "chat=" + chatID }
        web.load(URLRequest(url: target.url!, cachePolicy: .reloadIgnoringLocalCacheData))
    }

    func owned(_ url: URL?) -> Bool {
        guard let url else { return false }
        return url.scheme == home.scheme && url.host == home.host && url.port == home.port
            && url.user == nil && url.password == nil
    }

    func dispatch(_ name: String, _ detail: Any) {
        web.callAsyncJavaScript("window.dispatchEvent(new CustomEvent(name, {detail}));",
                                arguments: ["name": name, "detail": detail], in: nil, in: .page,
                                completionHandler: nil)
    }

    private func screenshot(_ id: String) {
        guard window.isKeyWindow, captureTask == nil, UUID(uuidString:id) != nil else {
            return dispatch("mychat-capture", ["id":id,"dataURL":""])
        }
#if SMOKE_TEST
        return dispatch("mychat-capture", ["id":id,"dataURL":""])
#else
        let folder = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString, isDirectory: true)
        let file = folder.appendingPathComponent("selection.png")
        let task = Process()
        task.executableURL = URL(fileURLWithPath: "/usr/sbin/screencapture")
        task.arguments = ["-i", "-s", "-x", "-t", "png", file.path]
        task.terminationHandler = { [weak self] task in
            defer { try? FileManager.default.removeItem(at: folder) }
            let png = task.terminationStatus == 0 ? try? Data(contentsOf: file) : nil
            let large = (png?.count ?? 0) > 10 * 1024 * 1024
            let dataURL = large ? "" : png.map { "data:image/png;base64," + $0.base64EncodedString() } ?? ""
            DispatchQueue.main.async { [weak self] in
                self?.captureTask = nil
                guard let self, self.owned(self.web.url) else { return }
                self.dispatch("mychat-capture", ["id":id,"dataURL":dataURL,"error":large])
            }
        }
        do {
            try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: false,
                                                    attributes: [.posixPermissions: 0o700])
            try task.run()
            captureTask = task
        } catch {
            try? FileManager.default.removeItem(at: folder)
            dispatch("mychat-capture", ["id":id,"dataURL":"","error":true])
        }
#endif
    }

    private func notify(_ title: String, _ body: String) {
        guard primary == nil, !NSApp.isActive else { return }
        let center = UNUserNotificationCenter.current()
        center.requestAuthorization(options: [.alert, .sound]) { allowed, _ in
            guard allowed else { return }
            let note = UNMutableNotificationContent()
            note.title = String(title.prefix(80))
            note.body = String(body.prefix(250))
            note.sound = .default
            UNUserNotificationCenter.current().add(UNNotificationRequest(identifier: UUID().uuidString, content: note, trigger: nil))
        }
    }
}

extension Desktop: WKScriptMessageHandler {
    func userContentController(_ controller: WKUserContentController, didReceive message: WKScriptMessage) {
        let origin = message.frameInfo.securityOrigin
        guard message.webView === web, message.frameInfo.isMainFrame, owned(web.url), web.url?.path == "/",
              origin.protocol == home.scheme, origin.host == home.host, [0,443].contains(origin.port),
              let payload = message.body as? [String: Any], let action = payload["action"] as? String else { return }
        let text = payload["text"] as? String ?? ""
        switch action {
        case "openChatWindow":
            guard window.isKeyWindow, let id = payload["id"] as? String,
                  id.range(of: #"\Ac_[a-zA-Z0-9_-]{32}\z"#, options: .regularExpression) != nil else { return }
            (primary ?? self).openChat(id)
        case "prepareUpdate","installUpdate":
            if primary == nil, let version=payload["version"] as? String {
                if action == "installUpdate", !chats.isEmpty {
                    dispatch("mychat-update", ["state":"windowsOpen", "version":version])
                    return
                }
                updater.request(version,install:action=="installUpdate",from:self)
            }
        case "copy":
            NSPasteboard.general.clearContents()
            NSPasteboard.general.setString(text, forType: .string)
        case "capture": screenshot(payload["id"] as? String ?? "")
        case "badge":
            guard primary == nil else { return }
            let count = payload["count"] as? Int ?? 0
            NSApp.dockTile.badgeLabel = count > 0 ? (count > 99 ? "99+" : String(count)) : nil
        case "notify":
            notify(payload["title"] as? String ?? "MyChat", payload["body"] as? String ?? String(localized: "notification.newMessage"))
        default: break
        }
    }
}

extension Desktop: UNUserNotificationCenterDelegate {
    nonisolated func userNotificationCenter(_ center: UNUserNotificationCenter, didReceive response: UNNotificationResponse,
                                            withCompletionHandler completionHandler: @escaping () -> Void) {
        DispatchQueue.main.async { [weak self] in self?.showWindow() }
        completionHandler()
    }
}

@main
enum MyChatApp {
    @MainActor
    static func main() {
        if CommandLine.arguments.count==3, CommandLine.arguments[1]=="--finish-update",
           let previous=Int32(CommandLine.arguments[2]), previous>1 {
            for _ in 0..<300 {
                if kill(previous,0) != 0 { break }
                usleep(100000)
            }
            try? MacRelease.run("/usr/bin/open",[Bundle.main.bundlePath])
            return
        }
        let app = NSApplication.shared
        let desktop = Desktop()
#if SMOKE_TEST
        guard CommandLine.arguments.contains("--smoke-test") else { exit(EXIT_FAILURE) }
        app.setActivationPolicy(.accessory)
#else
        app.setActivationPolicy(.regular)
#endif
        app.delegate = desktop
        withExtendedLifetime(desktop) { app.run() }
    }
}
