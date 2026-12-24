// Baton's native shell: one window around the local interface, plus what only a Mac app can do
// (menus, Dock badge, notifications, global shortcut, folder panels, focusing a Terminal tab).
import AppKit
import ServiceManagement
import Carbon.HIToolbox
import UserNotifications
import WebKit

struct CoreInfo {
    let port: Int
    let token: String
    let pid: Int32
    let version: String
}

// MARK: - Core process
final class Core {
    static let data =
        ProcessInfo.processInfo.environment["BATON_DATA"].map { URL(fileURLWithPath: $0) }
        ?? FileManager.default.homeDirectoryForCurrentUser.appendingPathComponent("Library/Application Support/Baton")
    static func info() -> CoreInfo? {
        guard let d = try? Data(contentsOf: data.appendingPathComponent("core.json")),
            let j = try? JSONSerialization.jsonObject(with: d) as? [String: Any],
            let port = j["port"] as? Int, let token = j["token"] as? String, let pid = j["pid"] as? Int32,
            kill(pid, 0) == 0 || errno == EPERM
        else { return nil }
        return CoreInfo(port: port, token: token, pid: pid, version: j["version"] as? String ?? "")
    }
    static func answers(_ c: CoreInfo) async -> Bool {
        var r = URLRequest(url: URL(string: "http://127.0.0.1:\(c.port)/index.html")!, timeoutInterval: 1.5)
        r.setValue(c.token, forHTTPHeaderField: "x-baton-token")
        guard let (_, res) = try? await URLSession.shared.data(for: r) else { return false }
        return (res as? HTTPURLResponse)?.statusCode == 200
    }
    /// Own session (setsid): agents keep working when the app quits, and launchd does not reap them with it.
    static func spawn() {
        guard let exe = Bundle.main.url(forAuxiliaryExecutable: "baton-core")?.path else { return }
        var attr: posix_spawnattr_t?
        posix_spawnattr_init(&attr)
        posix_spawnattr_setflags(&attr, Int16(POSIX_SPAWN_SETSID | POSIX_SPAWN_SETSIGMASK | POSIX_SPAWN_SETSIGDEF))
        // Dispatch threads block signals. Without a clean mask the core, its agents and their commands would never see SIGTERM.
        var none = sigset_t()
        var all = sigset_t()
        sigemptyset(&none)
        sigfillset(&all)
        posix_spawnattr_setsigmask(&attr, &none)
        posix_spawnattr_setsigdefault(&attr, &all)
        var fa: posix_spawn_file_actions_t?
        posix_spawn_file_actions_init(&fa)
        for fd in [Int32(0), 1, 2] { posix_spawn_file_actions_addopen(&fa, fd, "/dev/null", fd == 0 ? O_RDONLY : O_WRONLY, 0) }
        var pid: pid_t = 0
        let args: [UnsafeMutablePointer<CChar>?] = [strdup(exe), nil]
        _ = chdir(NSHomeDirectory())
        posix_spawn(&pid, exe, &fa, &attr, args, environ)
        posix_spawnattr_destroy(&attr)
        posix_spawn_file_actions_destroy(&fa)
        args.forEach { free($0) }
    }
    static func ready() async -> CoreInfo? {
        let mine = Bundle.main.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String
        if let c = info(), await answers(c) {
            if mine == nil || c.version == mine { return c }
            if await idle(c) {
                kill(c.pid, SIGTERM)
                try? await Task.sleep(nanoseconds: 1_500_000_000)
            } else {
                return c
            }
        }  // an older core with working agents is kept until they are done
        spawn()
        for _ in 0..<100 {
            try? await Task.sleep(nanoseconds: 100_000_000)
            if let c = info(), await answers(c) { return c }
        }
        return nil
    }
    static func idle(_ c: CoreInfo) async -> Bool {
        let l = Link()
        l.open(c) { _ in }
        let s = await l.call("status")
        l.close()
        return ((s?["working"] as? [Any])?.isEmpty ?? true)
    }
}

// MARK: - Direct line to the core, independent of the web view
final class Link: NSObject {
    private var task: URLSessionWebSocketTask?, n = 0, waits: [Int: (Any?) -> Void] = [:], on: (([String: Any]) -> Void)?
    private(set) var up = false
    var lost: (() -> Void)?
    func open(_ c: CoreInfo, _ f: @escaping ([String: Any]) -> Void) {
        on = f
        var r = URLRequest(url: URL(string: "ws://127.0.0.1:\(c.port)/ws")!)
        r.setValue(c.token, forHTTPHeaderField: "x-baton-token")
        let t = URLSession.shared.webSocketTask(with: r)
        t.maximumMessageSize = 64 << 20
        task = t
        t.resume()
        up = true
        send(["m": "hello", "p": ["kind": "shell"]])
        receive(t)
    }
    private func send(_ o: [String: Any]) {
        if let d = try? JSONSerialization.data(withJSONObject: o), let s = String(data: d, encoding: .utf8) {
            task?.send(.string(s)) { _ in }
        }
    }
    private func receive(_ t: URLSessionWebSocketTask) {
        t.receive { [weak self] r in
            DispatchQueue.main.async {
                guard let self, t === self.task else { return }
                switch r {
                case .failure:
                    self.up = false
                    self.task = nil
                    self.waits.values.forEach { $0(nil) }
                    self.waits = [:]
                    self.lost?()
                case .success(let m):
                    if case .string(let s) = m, let j = try? JSONSerialization.jsonObject(with: Data(s.utf8)) as? [String: Any] {
                        if j["t"] != nil { self.on?(j) } else if let id = j["id"] as? Int { self.waits.removeValue(forKey: id)?(j["r"]) }
                    }
                    self.receive(t)
                }
            }
        }
    }
    func call(_ m: String, _ p: [String: Any] = [:]) async -> [String: Any]? {
        await withCheckedContinuation { k in
            DispatchQueue.main.async {
                self.n += 1
                let id = self.n
                var done = false
                self.waits[id] = { v in
                    if !done {
                        done = true
                        k.resume(returning: v as? [String: Any])
                    }
                }
                self.send(["id": id, "m": m, "p": p])
                DispatchQueue.main.asyncAfter(deadline: .now() + 5) { self.waits.removeValue(forKey: id)?(nil) }
            }
        }
    }
    func close() {
        let t = task
        task = nil
        up = false
        t?.cancel(with: .goingAway, reason: nil)
    }
}

// MARK: - Window
final class Window: NSWindow {
    override var canBecomeKey: Bool { true }
    /// Places the traffic lights in the middle of the 52-point header.
    func placeButtons() {
        guard !styleMask.contains(.fullScreen), let c = standardWindowButton(.closeButton),
            let m = standardWindowButton(.miniaturizeButton), let z = standardWindowButton(.zoomButton), let box = c.superview?.superview
        else { return }
        let h = c.frame.height + 29
        var r = box.frame
        r.size.height = h
        r.origin.y = frame.height - h
        box.frame = r
        let gap = m.frame.minX - c.frame.minX
        for (i, b) in [c, m, z].enumerated() { b.setFrameOrigin(NSPoint(x: 19 + CGFloat(i) * gap, y: b.frame.minY)) }
    }
    override func layoutIfNeeded() {
        super.layoutIfNeeded()
        placeButtons()
    }
}

final class App: NSObject, NSApplicationDelegate, NSWindowDelegate, WKScriptMessageHandler, WKNavigationDelegate, WKUIDelegate,
    UNUserNotificationCenterDelegate, NSMenuItemValidation
{
    var window: Window!, web: WKWebView!, link = Link(), core: CoreInfo?, queued: [(String, Any?)] = [], loaded = false, quitting = false,
        hot: EventHotKeyRef?, hotStatus: OSStatus = -1, dragged = 0, restarts = 0

    func applicationDidFinishLaunching(_ n: Notification) {
        buildMenu()
        buildWindow()
        UNUserNotificationCenter.current().delegate = self
        registerHotKey()
        selfTest()
        Task { await connect() }
    }
    private func buildWindow() {
        window = Window(
            contentRect: NSRect(x: 0, y: 0, width: 1320, height: 860),
            styleMask: [.titled, .closable, .miniaturizable, .resizable, .fullSizeContentView], backing: .buffered, defer: false)
        window.title = "Baton"
        window.titlebarAppearsTransparent = true
        window.titleVisibility = .hidden
        window.minSize = NSSize(width: 860, height: 560)
        window.isReleasedWhenClosed = false
        window.delegate = self
        window.tabbingMode = .disallowed
        window.backgroundColor = .windowBackgroundColor
        let fx = NSVisualEffectView()
        fx.material = .sidebar
        fx.blendingMode = .behindWindow
        fx.state = .followsWindowActiveState
        let cfg = WKWebViewConfiguration()
        cfg.userContentController.add(WeakHandler(self), name: "baton")
        cfg.websiteDataStore = .nonPersistent()
        cfg.preferences.isElementFullscreenEnabled = false
        web = WKWebView(frame: NSRect(x: 0, y: 0, width: 1320, height: 860), configuration: cfg)
        web.setValue(false, forKey: "drawsBackground")
        web.translatesAutoresizingMaskIntoConstraints = false
        web.navigationDelegate = self
        web.uiDelegate = self
        web.allowsMagnification = false
        web.allowsLinkPreview = false
        if #available(macOS 13.3, *) { web.isInspectable = ProcessInfo.processInfo.environment["BATON_DEV"] != nil }
        window.contentView = fx
        fx.addSubview(web)
        // Constraints, not autoresizing: a view added to a parent that has no size yet would stay at zero and the window would look empty.
        NSLayoutConstraint.activate([
            web.leadingAnchor.constraint(equalTo: fx.leadingAnchor), web.trailingAnchor.constraint(equalTo: fx.trailingAnchor),
            web.topAnchor.constraint(equalTo: fx.topAnchor), web.bottomAnchor.constraint(equalTo: fx.bottomAnchor),
        ])
        if !window.setFrameUsingName("Baton") { window.center() }
        window.setFrameAutosaveName("Baton")
        window.placeButtons()
        // Opened by macOS at login: ready for the phone and in the Dock, without a window in the way.
        let e = NSAppleEventManager.shared().currentAppleEvent
        if e?.eventID == kAEOpenApplication, e?.paramDescriptor(forKeyword: keyAEPropData)?.enumCodeValue == keyAELaunchedAsLogInItem { return }
        show()
    }
    @MainActor private func connect() async {
        guard let c = await Core.ready() else {
            let a = NSAlert()
            a.messageText = "Baton's core did not start"
            a.informativeText = "The log is in ~/Library/Application Support/Baton/logs."
            a.addButton(withTitle: "Try Again")
            a.addButton(withTitle: "Quit")
            if a.runModal() == .alertFirstButtonReturn {
                await connect()
            } else {
                quitting = true
                NSApp.terminate(nil)
            }
            return
        }
        core = c
        link.lost = { [weak self] in
            guard let self, !self.quitting else { return }
            self.restarts += 1
            DispatchQueue.main.asyncAfter(deadline: .now() + min(8, 0.4 * Double(self.restarts))) { Task { await self.connect() } }
        }
        link.open(c) { [weak self] e in self?.event(e) }
        web.load(URLRequest(url: URL(string: "http://127.0.0.1:\(c.port)/?t=\(c.token)")!))
        DispatchQueue.main.asyncAfter(deadline: .now() + 20) { self.restarts = 0 }
    }
    private func event(_ e: [String: Any]) {
        switch e["t"] as? String {
        case "badge":
            let n = e["n"] as? Int ?? 0
            NSApp.dockTile.badgeLabel = n > 0 ? String(n) : nil
        case "notify": notify(e)
        default: break
        }
    }
    private func notify(_ e: [String: Any]) {
        let c = UNMutableNotificationContent()
        c.title = e["title"] as? String ?? "Baton"
        let need = e["kind"] as? String == "needs"
        let job = e["kind"] as? String == "job"
        let body = e["body"] as? String ?? ""
        c.subtitle = [e["sub"] as? String, need ? "needs you" : job ? body : "finished"].compactMap { $0 }.joined(separator: " ")
        c.body = job ? "" : body
        let uid = e["uid"] as? String ?? "job-" + c.title
        c.userInfo = ["uid": uid, "machine": e["machine"] as? String ?? ""]
        c.threadIdentifier = uid
        if need { c.sound = .default }
        // Permission is asked for from the window (see "notifyAsk"), never here: a question nobody sees counts as a refusal.
        UNUserNotificationCenter.current().add(
            UNNotificationRequest(identifier: uid + (need ? "-need" : "-done"), content: c, trigger: nil))
    }
    /// "ask" (never asked), "on" or "off" (refused in macOS).
    private func notifyState(_ id: Any?, ask: Bool) {
        Task { @MainActor in
            let c = UNUserNotificationCenter.current()
            if ask { _ = try? await c.requestAuthorization(options: [.alert, .sound, .badge]) }
            let s = await c.notificationSettings().authorizationStatus
            reply(id, s == .notDetermined ? "ask" : s == .denied ? "off" : "on")
        }
    }
    func userNotificationCenter(
        _ c: UNUserNotificationCenter, didReceive r: UNNotificationResponse, withCompletionHandler done: @escaping () -> Void
    ) {
        let info = r.notification.request.content.userInfo
        DispatchQueue.main.async {
            self.show()
            if let m = info["machine"] as? String, !m.isEmpty { self.command("machine", m) } else if let u = info["uid"] as? String {
                self.command("open", u)
            }
            done()
        }
    }
    func userNotificationCenter(
        _ c: UNUserNotificationCenter, willPresent n: UNNotification,
        withCompletionHandler done: @escaping (UNNotificationPresentationOptions) -> Void
    ) { done([.banner, .list, .sound]) }

    /// BATON_SELFTEST=1: prints what the window really shows and quits. Used by the native test.
    private func selfTest() {
        guard ProcessInfo.processInfo.environment["BATON_SELFTEST"] != nil else { return }
        DispatchQueue.main.asyncAfter(deadline: .now() + 5) {
            self.web.evaluateJavaScript(
                "JSON.stringify({w:innerWidth,h:innerHeight,rows:document.querySelectorAll('.row-s').length,cls:document.documentElement.className,hidden:document.hidden,text:document.body.innerText.length,html:document.body.innerHTML.slice(0,160),url:location.pathname,sheets:document.styleSheets.length,sheet:(document.querySelector(\'.sheet .chip.big\')||{}).textContent||\'\',prompt:(document.querySelector(\'.sheet textarea\')||{}).value||\'\'})"
            ) { v, e in
                print(
                    "web", NSStringFromRect(self.web.frame), "content", NSStringFromRect(self.window.contentView!.frame), "url",
                    self.web.url?.path ?? "none", "loading", self.web.isLoading, "core", self.core?.port ?? 0)
                print(v ?? "no answer", e?.localizedDescription ?? "")
                Task { @MainActor in
                    await self.nativeChecks()
                    self.finishSelfTest()
                }
            }
        }
    }
    /// What only the native side knows: the shortcut, dragging by the header, and the permissions macOS has given.
    @MainActor private func nativeChecks() async {
        // The shortcut's own event, sent to the handler: hides the active app or shows the hidden one.
        func press() async -> Bool {
            var e: EventRef?
            CreateEvent(nil, OSType(kEventClassKeyboard), UInt32(kEventHotKeyPressed), 0, 0, &e)
            if let e { SendEventToEventTarget(e, GetApplicationEventTarget()) }
            try? await Task.sleep(for: .milliseconds(400))
            return NSApp.isHidden || !window.isVisible
        }
        let before = NSApp.isHidden || !window.isVisible
        let active = NSApp.isActive
        let once = await press()
        if once { _ = await press() }
        _ = try? await web.evaluateJavaScript(
            "document.querySelector('.side-t').dispatchEvent(new MouseEvent('mousedown',{bubbles:true,button:0,detail:1}));1")
        try? await Task.sleep(for: .milliseconds(150))
        // The settings show what macOS has said about the folders.
        _ = try? await web.evaluateJavaScript("baton.command('settings');1")
        try? await Task.sleep(for: .milliseconds(600))
        let folders =
            (try? await web.evaluateJavaScript(
                "[...document.querySelectorAll('.toggle')].filter((t)=>t.textContent.includes('Use all folders')).map((t)=>t.querySelector('small').textContent+' / '+t.querySelector('.btn').textContent).join()||'not shown'"
            )) as? String
        let n = await UNUserNotificationCenter.current().notificationSettings()
        let t = NSAppleEventDescriptor(bundleIdentifier: "com.apple.Terminal")
        let a = AEDeterminePermissionToAutomateTarget(t.aeDesc, typeWildCard, typeWildCard, false)
        let words: [OSStatus: String] = [0: "allowed", -1743: "denied", -1744: "asks at first use", -600: "Terminal is not running"]
        let close = window.standardWindowButton(.closeButton)?.frame.minX ?? 0
        print(
            "shortcut registered:", hotStatus == noErr, "active:", active, "toggles:", before != once || !active, "| header drag:",
            dragged > 0, "| notifications:", ["not asked", "denied", "allowed", "provisional", "ephemeral"][min(4, n.authorizationStatus.rawValue)],
            "| Terminal automation:", words[a] ?? "\(a)", "| folders:", folders ?? "no answer", "| window buttons at:", close, "| menus:", NSApp.mainMenu?.items.count ?? 0)
    }
    private func finishSelfTest() {
        quitting = true
        guard let out = ProcessInfo.processInfo.environment["BATON_SELFTEST"], out.hasSuffix(".png") else { exit(0) }
        let c = WKSnapshotConfiguration()
        c.afterScreenUpdates = true
        web.takeSnapshot(with: c) { i, _ in
            if let t = i?.tiffRepresentation, let p = NSBitmapImageRep(data: t)?.representation(using: .png, properties: [:]) {
                try? p.write(to: URL(fileURLWithPath: out))
            }
            exit(0)
        }
    }

    // MARK: web view
    func command(_ c: String, _ a: Any? = nil) {
        guard loaded else {
            queued.append((c, a))
            return
        }
        let arg = a.flatMap { try? JSONSerialization.data(withJSONObject: [$0]) }.flatMap { String(data: $0, encoding: .utf8) } ?? "[]"
        web.evaluateJavaScript("window.baton&&baton.command(\(js(c)),...\(arg))")
    }
    private func js(_ s: String) -> String {
        String(data: try! JSONSerialization.data(withJSONObject: [s]), encoding: .utf8)!.dropFirst().dropLast().description
    }
    func webView(_ w: WKWebView, didFailProvisionalNavigation n: WKNavigation!, withError e: Error) {
        NSLog("Baton page: %@", e.localizedDescription)
    }
    func webView(_ w: WKWebView, didFinish n: WKNavigation!) {
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.25) {
            self.loaded = true
            let q = self.queued
            self.queued = []
            q.forEach { self.command($0.0, $0.1) }
        }
    }
    func webViewWebContentProcessDidTerminate(_ w: WKWebView) {
        loaded = false
        if let c = core { w.load(URLRequest(url: URL(string: "http://127.0.0.1:\(c.port)/?t=\(c.token)")!)) }
    }
    func webView(_ w: WKWebView, decidePolicyFor a: WKNavigationAction, decisionHandler d: @escaping (WKNavigationActionPolicy) -> Void) {
        guard let u = a.request.url else { return d(.cancel) }
        if u.host == "127.0.0.1", u.port == core?.port {
            d(.allow)
        } else {
            d(.cancel)
            openExternal(u)
        }
    }
    func webView(_ w: WKWebView, createWebViewWith c: WKWebViewConfiguration, for a: WKNavigationAction, windowFeatures f: WKWindowFeatures)
        -> WKWebView?
    {
        if let u = a.request.url { openExternal(u) }
        return nil
    }
    func webView(
        _ w: WKWebView, runOpenPanelWith p: WKOpenPanelParameters, initiatedByFrame f: WKFrameInfo,
        completionHandler done: @escaping ([URL]?) -> Void
    ) {
        let o = NSOpenPanel()
        o.allowsMultipleSelection = p.allowsMultipleSelection
        o.canChooseDirectories = false
        o.beginSheetModal(for: window) { done($0 == .OK ? o.urls : nil) }
    }
    private func openExternal(_ u: URL) {
        if ["http", "https", "mailto"].contains(u.scheme?.lowercased() ?? "") { NSWorkspace.shared.open(u) }
    }
    func userContentController(_ c: WKUserContentController, didReceive m: WKScriptMessage) {
        guard m.frameInfo.isMainFrame, m.frameInfo.securityOrigin.host == "127.0.0.1", let b = m.body as? [String: Any],
            let k = b["m"] as? String
        else { return }
        switch k {
        case "drag":
            dragged += 1
            drag()
        case "zoom":
            if UserDefaults.standard.string(forKey: "AppleActionOnDoubleClick") == "Minimize" {
                window.performMiniaturize(nil)
            } else {
                window.performZoom(nil)
            }
        case "openUrl": if let s = b["url"] as? String, let u = URL(string: s) { openExternal(u) }
        case "theme":
            let t = b["theme"] as? String
            NSApp.appearance = t == "dark" ? NSAppearance(named: .darkAqua) : t == "light" ? NSAppearance(named: .aqua) : nil
        case "pickFolder":
            let o = NSOpenPanel()
            o.canChooseFiles = false
            o.canChooseDirectories = true
            o.canCreateDirectories = true
            o.prompt = "Choose"
            if let p = b["path"] as? String, !p.isEmpty { o.directoryURL = URL(fileURLWithPath: (p as NSString).expandingTildeInPath) }
            o.beginSheetModal(for: window) { r in self.reply(b["id"], r == .OK ? o.url?.path : nil) }
        case "front": NSApp.activate(ignoringOtherApps: true)
        case "focusTerminal": if let t = b["tty"] as? String { focusTerminal(t) }
        case "loginItem":
            if let on = b["set"] as? Bool { try? on ? SMAppService.mainApp.register() : SMAppService.mainApp.unregister() }
            reply(b["id"], SMAppService.mainApp.status == .enabled ? "on" : "off")
        case "diskState":
            // Reading this file needs Full Disk Access. Trying it asks nobody anything, and it puts Baton on the list in System Settings.
            let f = Darwin.open(NSHomeDirectory() + "/Library/Application Support/com.apple.TCC/TCC.db", O_RDONLY)
            if f >= 0 { close(f) }
            reply(b["id"], f >= 0 ? "on" : "off")
        case "diskSettings":
            NSWorkspace.shared.open(
                URL(string: "x-apple.systempreferences:com.apple.settings.PrivacySecurity.extension?Privacy_AllFiles")!)
        case "notifyState": notifyState(b["id"], ask: false)
        case "notifyAsk": notifyState(b["id"], ask: true)
        case "notifySettings":
            NSWorkspace.shared.open(
                URL(
                    string: "x-apple.systempreferences:com.apple.Notifications-Settings.extension?id="
                        + (Bundle.main.bundleIdentifier ?? ""))!)
        default: break
        }
    }
    /// The page asks for the drag a moment after the click, so the current event may be another one, or the button may be up again.
    private func drag() {
        guard NSEvent.pressedMouseButtons & 1 == 1 else { return }
        let e =
            NSApp.currentEvent.flatMap { $0.type == .leftMouseDown || $0.type == .leftMouseDragged ? $0 : nil }
            ?? NSEvent.mouseEvent(
                with: .leftMouseDown, location: window.mouseLocationOutsideOfEventStream, modifierFlags: [],
                timestamp: ProcessInfo.processInfo.systemUptime, windowNumber: window.windowNumber, context: nil, eventNumber: 0,
                clickCount: 1, pressure: 1)
        if let e { window.performDrag(with: e) }
    }
    private func reply(_ id: Any?, _ v: String?) {
        guard let id = id as? Int else { return }
        web.evaluateJavaScript("baton.reply(\(id),\(v.map { js($0) } ?? "null"))")
    }
    private func focusTerminal(_ tty: String) {
        guard tty.range(of: #"^/dev/ttys\d+$"#, options: .regularExpression) != nil else { return }
        let s =
            "tell application \"Terminal\"\nrepeat with w in windows\nrepeat with t in tabs of w\nif tty of t is \"\(tty)\" then\nset selected of t to true\nset index of w to 1\nactivate\nreturn true\nend if\nend repeat\nend repeat\nend tell\nreturn false"
        var err: NSDictionary?
        let r = NSAppleScript(source: s)?.executeAndReturnError(&err)
        if let err {
            let denied = (err[NSAppleScript.errorNumber] as? Int) == -1743
            web.evaluateJavaScript(
                "baton.toast&&baton.toast(\(js(denied ? "Allow Baton to control Terminal in System Settings › Privacy & Security › Automation" : "Terminal could not be reached")))"
            )
        } else if r?.booleanValue == false {
            web.evaluateJavaScript("baton.toast&&baton.toast(\(js("This session runs in another app than Terminal")))")
        }
    }

    // MARK: app life
    func show() {
        window.makeKeyAndOrderFront(nil)
        NSApp.activate(ignoringOtherApps: true)
    }
    func applicationShouldHandleReopen(_ s: NSApplication, hasVisibleWindows v: Bool) -> Bool {
        show()
        return true
    }
    func applicationShouldTerminateAfterLastWindowClosed(_ s: NSApplication) -> Bool { false }
    func applicationSupportsSecureRestorableState(_ a: NSApplication) -> Bool { true }
    func windowDidResize(_ n: Notification) { window.placeButtons() }
    func windowDidExitFullScreen(_ n: Notification) { window.placeButtons() }
    func windowDidBecomeKey(_ n: Notification) { window.placeButtons() }
    func application(_ a: NSApplication, open urls: [URL]) {
        for u in urls {
            if u.isFileURL {
                var d: ObjCBool = false
                if FileManager.default.fileExists(atPath: u.path, isDirectory: &d) {
                    let p = d.boolValue ? u.path : u.deletingLastPathComponent().path
                    var c = URLComponents()
                    c.scheme = "baton"
                    c.host = "new"
                    c.queryItems = [URLQueryItem(name: "dir", value: p)]
                    command("link", c.string!)
                }
            } else {
                command("link", u.absoluteString)
            }
        }
        if window != nil { show() }
    }
    /// The whole Mac is going down (log out, restart, shut down), perhaps with nobody there to answer a question.
    private var macEnds: Bool {
        let e = NSAppleEventManager.shared().currentAppleEvent
        let why = e?.attributeDescriptor(forKeyword: kAEQuitReason) ?? e?.paramDescriptor(forKeyword: kAEQuitReason)
        return [kAELogOut, kAEReallyLogOut, kAEShowRestartDialog, kAEShowShutdownDialog, kAERestart, kAEShutDown].contains(why?.typeCodeValue ?? 0)
    }
    func applicationShouldTerminate(_ s: NSApplication) -> NSApplication.TerminateReply {
        if quitting || !link.up { return .terminateNow }
        let macEnds = self.macEnds
        Task { @MainActor in
            let st = await link.call("status")
            let busy = (st?["working"] as? [[String: Any]]) ?? []
            let armed = st?["armed"] as? Int ?? 0
            let phones = st?["phones"] as? Bool ?? false
            let timers = st?["timers"] as? Int ?? 0
            let watches = st?["watches"] as? Int ?? 0
            var mode = "stop"
            // Messages, phones and watched jobs go on after the next start; only work in progress is worth holding up the Mac.
            if !busy.isEmpty || (!macEnds && (timers > 0 || armed > 0 || watches > 0 || phones)) {
                show()
                let a = NSAlert()
                a.messageText =
                    !busy.isEmpty
                    ? "\(busy.count) \(busy.count == 1 ? "agent is" : "agents are") still working"
                    : timers > 0
                        ? "\(timers) \(timers == 1 ? "agent waits" : "agents wait") for a timer"
                        : armed > 0
                            ? "\(armed) scheduled \(armed == 1 ? "message is" : "messages are") waiting"
                            : watches > 0
                                ? "\(watches) \(watches == 1 ? "job is" : "jobs are") being watched"
                                : "Your phone will not reach Baton after this"
                a.informativeText =
                    (busy.prefix(4).compactMap { $0["title"] as? String }.map { "• " + $0 }.joined(separator: "\n")
                    + "\n\nBaton can stay in the background without its window."
                    + (phones ? "" : " It ends by itself when everything is done."))
                    .trimmingCharacters(in: .whitespacesAndNewlines)
                a.addButton(withTitle: "Stay in Background")
                a.addButton(withTitle: "Cancel")
                a.addButton(withTitle: busy.isEmpty ? "Quit" : "Stop and Quit")
                let r = a.runModal()
                if r == .alertSecondButtonReturn {
                    NSApp.reply(toApplicationShouldTerminate: false)
                    return
                }
                mode = r == .alertFirstButtonReturn ? "background" : "stop"
            }
            quitting = true
            _ = await link.call("quit", ["mode": mode])
            NSApp.reply(toApplicationShouldTerminate: true)
        }
        return .terminateLater
    }
    private func registerHotKey() {
        var spec = EventTypeSpec(eventClass: OSType(kEventClassKeyboard), eventKind: UInt32(kEventHotKeyPressed))
        InstallEventHandler(
            GetApplicationEventTarget(),
            { _, _, _ in
                DispatchQueue.main.async {
                    let a = NSApp.delegate as! App
                    if NSApp.isActive && a.window.isVisible { NSApp.hide(nil) } else { a.show() }
                }
                return noErr
            }, 1, &spec, nil, nil)
        hotStatus = RegisterEventHotKey(
            UInt32(kVK_ANSI_B), UInt32(controlKey | optionKey | cmdKey), EventHotKeyID(signature: 0x4254_4E31, id: 1),
            GetApplicationEventTarget(), 0, &hot)
    }

    // MARK: menus
    @objc func run(_ i: NSMenuItem) {
        if let c = i.representedObject as? String {
            show()
            command(c)
        }
    }
    @objc func reload(_ s: Any?) {
        loaded = false
        Task { await connect() }
    }
    func validateMenuItem(_ i: NSMenuItem) -> Bool { true }
    private func buildMenu() {
        let bar = NSMenu()
        func menu(_ t: String) -> NSMenu {
            let i = NSMenuItem()
            let m = NSMenu(title: t)
            i.submenu = m
            bar.addItem(i)
            return m
        }
        func add(_ m: NSMenu, _ t: String, _ c: String, _ k: String = "", _ mod: NSEvent.ModifierFlags = .command) {
            let i = NSMenuItem(title: t, action: #selector(run(_:)), keyEquivalent: k)
            i.keyEquivalentModifierMask = mod
            i.representedObject = c
            i.target = self
            m.addItem(i)
        }
        func sys(_ m: NSMenu, _ t: String, _ s: Selector, _ k: String = "", _ mod: NSEvent.ModifierFlags = .command) {
            let i = NSMenuItem(title: t, action: s, keyEquivalent: k)
            i.keyEquivalentModifierMask = mod
            m.addItem(i)
        }
        let a = menu("Baton")
        sys(a, "About Baton", #selector(NSApplication.orderFrontStandardAboutPanel(_:)))
        a.addItem(.separator())
        add(a, "Settings…", "settings", ",")
        a.addItem(.separator())
        sys(a, "Hide Baton", #selector(NSApplication.hide(_:)), "h")
        sys(a, "Hide Others", #selector(NSApplication.hideOtherApplications(_:)), "h", [.command, .option])
        a.addItem(.separator())
        sys(a, "Quit Baton", #selector(NSApplication.terminate(_:)), "q")
        let f = menu("File")
        add(f, "New Session…", "new", "n")
        add(f, "Search…", "palette", "k")
        f.addItem(.separator())
        sys(f, "Close Window", #selector(NSWindow.performClose(_:)), "w")
        let e = menu("Edit")
        sys(e, "Undo", Selector(("undo:")), "z")
        sys(e, "Redo", Selector(("redo:")), "z", [.command, .shift])
        e.addItem(.separator())
        sys(e, "Cut", #selector(NSText.cut(_:)), "x")
        sys(e, "Copy", #selector(NSText.copy(_:)), "c")
        sys(e, "Paste", #selector(NSText.paste(_:)), "v")
        sys(e, "Select All", #selector(NSText.selectAll(_:)), "a")
        let v = menu("View")
        for (i, x) in [("Now", "now"), ("Relay", "relay"), ("Capacity", "capacity"), ("Insights", "insights"), ("Machines", "systems"), ("Connections", "connections")]
            .enumerated()
        { add(v, x.0, x.1, String(i + 1)) }
        v.addItem(.separator())
        add(v, "Back", "back", "[")
        add(v, "Forward", "forward", "]")
        v.addItem(.separator())
        add(v, "Details", "inspector", "i")
        add(v, "Terminal", "terminal", "`", .control)
        v.addItem(.separator())
        let r = NSMenuItem(title: "Reload", action: #selector(reload(_:)), keyEquivalent: "r")
        r.target = self
        v.addItem(r)
        sys(v, "Enter Full Screen", #selector(NSWindow.toggleFullScreen(_:)), "f", [.command, .control])
        let s = menu("Session")
        add(s, "Go to the One That Needs Me", "attention", "a", [.command, .shift])
        s.addItem(.separator())
        add(s, "Next Session", "next", String(UnicodeScalar(NSDownArrowFunctionKey)!), [.command, .option])
        add(s, "Previous Session", "prev", String(UnicodeScalar(NSUpArrowFunctionKey)!), [.command, .option])
        s.addItem(.separator())
        add(s, "Stop Agent", "stop", ".")
        let w = menu("Window")
        sys(w, "Minimize", #selector(NSWindow.performMiniaturize(_:)), "m")
        sys(w, "Zoom", #selector(NSWindow.performZoom(_:)))
        NSApp.windowsMenu = w
        NSApp.mainMenu = bar
    }
}
/// WKUserContentController keeps its handlers alive; this breaks the cycle.
final class WeakHandler: NSObject, WKScriptMessageHandler {
    weak var t: App?
    init(_ t: App) { self.t = t }
    func userContentController(_ c: WKUserContentController, didReceive m: WKScriptMessage) { t?.userContentController(c, didReceive: m) }
}

// MARK: - Offscreen snapshots for visual checks: Baton --snapshot <url> <png> <WxH> [light|dark] [js] [wait seconds]
final class Snap: NSObject, WKNavigationDelegate {
    let a = CommandLine.arguments
    var web: WKWebView!, win: NSWindow!
    func start() {
        let s = a[4].split(separator: "x").compactMap { Double($0) }
        let r = NSRect(x: -9000, y: -9000, width: s[0], height: s[1])
        NSApp.appearance = NSAppearance(named: a.count > 5 && a[5] == "dark" ? .darkAqua : .aqua)
        win = NSWindow(contentRect: r, styleMask: .borderless, backing: .buffered, defer: false)
        let c = WKWebViewConfiguration()
        c.websiteDataStore = .nonPersistent()
        web = WKWebView(frame: NSRect(origin: .zero, size: r.size), configuration: c)
        web.navigationDelegate = self
        win.contentView = web
        win.orderFrontRegardless()
        web.load(URLRequest(url: URL(string: a[2])!))
        DispatchQueue.main.asyncAfter(deadline: .now() + 40) {
            print("snapshot timeout")
            exit(2)
        }
    }
    func webView(_ w: WKWebView, didFinish n: WKNavigation!) {
        w.evaluateJavaScript(
            "var s=document.createElement('style');s.textContent='*,*:before,*:after{animation:none!important;transition:none!important}';document.head.append(s)"
        )  // offscreen windows freeze animations at their first frame
        DispatchQueue.main.asyncAfter(deadline: .now() + 1.1) {
            let go = {
                DispatchQueue.main.asyncAfter(deadline: .now() + (self.a.count > 7 ? Double(self.a[7])! : 0.9)) {
                    let c = WKSnapshotConfiguration()
                    c.afterScreenUpdates = true
                    w.takeSnapshot(with: c) { i, e in
                        guard let i, let t = i.tiffRepresentation,
                            let p = NSBitmapImageRep(data: t)?.representation(using: .png, properties: [:])
                        else {
                            print("snapshot failed", e ?? "")
                            exit(1)
                        }
                        try! p.write(to: URL(fileURLWithPath: self.a[3]))
                        exit(0)
                    }
                }
            }
            if self.a.count > 6, !self.a[6].isEmpty {
                w.callAsyncJavaScript(self.a[6], arguments: [:], in: nil, in: .page) { r in
                    switch r {
                    case .success(let v): print(v)
                    case .failure(let e): print("js:", (e as NSError).userInfo["WKJavaScriptExceptionMessage"] ?? e.localizedDescription)
                    }
                    go()
                }
            } else {
                go()
            }
        }
    }
}
let app = NSApplication.shared
if CommandLine.arguments.count > 4, CommandLine.arguments[1] == "--snapshot" {
    app.setActivationPolicy(.accessory)
    let s = Snap()
    DispatchQueue.main.async { s.start() }
    withExtendedLifetime(s) { app.run() }
} else if CommandLine.arguments.contains("--notifications") {
    // What macOS says about Baton's notifications. An answer that was given before comes back without a new question.
    app.setActivationPolicy(.prohibited)
    Task { @MainActor in
        let c = UNUserNotificationCenter.current()
        let n = await c.notificationSettings()
        print("status:", n.authorizationStatus.rawValue, "alerts:", n.alertSetting.rawValue, "center:", n.notificationCenterSetting.rawValue)
        if n.authorizationStatus != .notDetermined {
            do { print("asked again:", try await c.requestAuthorization(options: [.alert, .sound, .badge])) } catch { print("error:", error) }
        }
        exit(0)
    }
    app.run()
} else {
    let d = App()
    app.delegate = d
    app.setActivationPolicy(.regular)
    withExtendedLifetime(d) { app.run() }
}
