import Cocoa
import Darwin
import WebKit

@_silgen_name("proc_listchildpids")
private func procListChildPIDs(_ ppid: pid_t, _ buffer: UnsafeMutableRawPointer?, _ bufferSize: Int32) -> Int32

private enum ServerStartOutcome {
    case ready(url: URL, wasReused: Bool)
    case failed(message: String)
}

private final class ServerProcessManager {
    private static let startupTimeoutSeconds: TimeInterval = 25.0
    private static let shutdownTimeoutSeconds: TimeInterval = 6.0
    private static let maxDiagnosticChars = 4096
    private static let readyRegex: NSRegularExpression = {
        let pattern = "^Memory Hub · (http://127\\.0\\.0\\.1:([0-9]{1,5})/)\\r?$"
        return try! NSRegularExpression(pattern: pattern, options: [])
    }()

    private let appDirectory: URL
    private let lock = NSLock()
    private let lineQueue = DispatchQueue(label: "app.memoryhub.desktop.launcher")

    private var process: Process?
    private var stdoutPipe: Pipe?
    private var stderrPipe: Pipe?
    private var stdoutBuffer = Data()
    private var stderrBuffer = Data()
    private var stdoutTail = ""
    private var stderrTail = ""
    private var readyURL: URL?
    private var readyDelivered = false
    private var wasReused = false
    private var stopping = false
    private var stopCompleted = false
    private var startupTimer: DispatchSourceTimer?
    private var startupCompletion: ((ServerStartOutcome) -> Void)?
    private var terminationSemaphore: DispatchSemaphore?

    var onUnexpectedExit: ((String) -> Void)?

    init(appDirectory: URL) {
        self.appDirectory = appDirectory
    }

    var needsTermination: Bool {
        lock.lock()
        defer { lock.unlock() }
        guard let process = process else {
            return false
        }
        return !wasReused && process.isRunning
    }

    func start(completion: @escaping (ServerStartOutcome) -> Void) {
        let nodeURL = appDirectory.appendingPathComponent("runtime/node")
        let launchScriptURL = appDirectory.appendingPathComponent("scripts/launch.mjs")

        if !FileManager.default.isExecutableFile(atPath: nodeURL.path) {
            completion(.failed(message: "未找到可执行的内置运行时 runtime/node。\n\n请完整解压 Memory Hub 应用包后再打开。\n检查路径 \(nodeURL.path)"))
            return
        }

        if !FileManager.default.fileExists(atPath: launchScriptURL.path) {
            completion(.failed(message: "未找到启动脚本 scripts/launch.mjs。\n\n请完整解压 Memory Hub 应用包后再打开。\n检查路径 \(launchScriptURL.path)"))
            return
        }

        let launcher = Process()
        launcher.executableURL = nodeURL
        launcher.arguments = [launchScriptURL.path]
        launcher.currentDirectoryURL = appDirectory
        launcher.standardInput = FileHandle.nullDevice

        var env = ProcessInfo.processInfo.environment
        env["MH_NO_OPEN"] = "1"
        launcher.environment = env

        let outPipe = Pipe()
        let errPipe = Pipe()
        launcher.standardOutput = outPipe
        launcher.standardError = errPipe

        let doneSemaphore = DispatchSemaphore(value: 0)

        lock.lock()
        self.process = launcher
        self.stdoutPipe = outPipe
        self.stderrPipe = errPipe
        self.startupCompletion = completion
        self.terminationSemaphore = doneSemaphore
        self.readyURL = nil
        self.readyDelivered = false
        self.wasReused = false
        self.stopping = false
        self.stopCompleted = false
        self.stdoutBuffer = Data()
        self.stderrBuffer = Data()
        self.stdoutTail = ""
        self.stderrTail = ""
        lock.unlock()

        outPipe.fileHandleForReading.readabilityHandler = { [weak self] handle in
            let data = handle.availableData
            self?.handleChunk(data, isError: false, handle: handle)
        }

        errPipe.fileHandleForReading.readabilityHandler = { [weak self] handle in
            let data = handle.availableData
            self?.handleChunk(data, isError: true, handle: handle)
        }

        launcher.terminationHandler = { [weak self] proc in
            doneSemaphore.signal()
            self?.handleTermination(status: proc.terminationStatus, reason: proc.terminationReason)
        }

        let timer = DispatchSource.makeTimerSource(queue: lineQueue)
        timer.schedule(deadline: .now() + Self.startupTimeoutSeconds)
        timer.setEventHandler { [weak self] in
            self?.handleStartupTimeout()
        }

        lock.lock()
        self.startupTimer = timer
        lock.unlock()
        timer.resume()

        let previousMask = umask(0o077)
        do {
            try launcher.run()
            umask(previousMask)
        } catch {
            umask(previousMask)
            lock.lock()
            self.process = nil
            lock.unlock()
            cancelTimer()
            closePipes()
            finishStartup(.failed(message: "无法启动内置 Node.js 进程。\n\n\(error.localizedDescription)"))
        }
    }

    func stopGracefully(completion: @escaping () -> Void) {
        let targetProcess: Process?
        let semaphore: DispatchSemaphore?
        let shouldSignal: Bool

        lock.lock()
        if stopCompleted {
            lock.unlock()
            completion()
            return
        }
        stopping = true
        cancelTimerLocked()
        targetProcess = process
        semaphore = terminationSemaphore
        shouldSignal = !wasReused && (targetProcess?.isRunning == true)
        lock.unlock()

        guard let proc = targetProcess, shouldSignal else {
            closePipes()
            lock.lock()
            stopCompleted = true
            lock.unlock()
            completion()
            return
        }

        DispatchQueue.global(qos: .userInitiated).async { [weak self] in
            let pid = proc.processIdentifier
            proc.terminate()

            let waitResult = semaphore?.wait(timeout: .now() + Self.shutdownTimeoutSeconds) ?? .success
            if waitResult == .timedOut && proc.isRunning {
                let liveChildren = Self.listChildPIDs(parentPID: pid)
                for childPID in liveChildren where childPID > 0 {
                    kill(childPID, SIGKILL)
                }
                kill(pid, SIGKILL)
                _ = semaphore?.wait(timeout: .now() + 1.0)
            }

            if let self = self {
                self.closePipes()
                self.lock.lock()
                self.stopCompleted = true
                self.lock.unlock()
            }
            completion()
        }
    }

    static func parseReadyURL(from line: String) -> URL? {
        let nsRange = NSRange(line.startIndex..<line.endIndex, in: line)
        guard let match = readyRegex.firstMatch(in: line, options: [], range: nsRange),
              let urlRange = Range(match.range(at: 1), in: line),
              let portRange = Range(match.range(at: 2), in: line),
              let port = Int(line[portRange]),
              (1...65535).contains(port),
              let candidate = URL(string: String(line[urlRange])) else {
            return nil
        }

        guard candidate.scheme?.lowercased() == "http",
              candidate.host == "127.0.0.1",
              candidate.port == port,
              candidate.user == nil,
              candidate.password == nil,
              candidate.path == "/" else {
            return nil
        }
        return candidate
    }

    private func handleChunk(_ data: Data, isError: Bool, handle: FileHandle) {
        if data.isEmpty {
            handle.readabilityHandler = nil
            lineQueue.async { [weak self] in
                self?.flushRemainder(isError: isError)
            }
            return
        }

        lineQueue.async { [weak self] in
            guard let self = self else { return }
            self.lock.lock()
            var lines: [String] = []
            if isError {
                self.stderrBuffer.append(data)
                lines = Self.drainLines(from: &self.stderrBuffer)
            } else {
                self.stdoutBuffer.append(data)
                lines = Self.drainLines(from: &self.stdoutBuffer)
            }
            self.lock.unlock()

            for line in lines {
                self.processLine(line, isError: isError)
            }
        }
    }

    private func flushRemainder(isError: Bool) {
        lock.lock()
        let remainder: Data
        if isError {
            remainder = stderrBuffer
            stderrBuffer = Data()
        } else {
            remainder = stdoutBuffer
            stdoutBuffer = Data()
        }
        lock.unlock()

        guard !remainder.isEmpty else { return }
        let line = String(decoding: remainder, as: UTF8.self)
        processLine(line, isError: isError)
    }

    private func processLine(_ line: String, isError: Bool) {
        var outcomeToDeliver: ServerStartOutcome?

        lock.lock()
        if isError {
            Self.appendTail(&stderrTail, line: line)
        } else {
            Self.appendTail(&stdoutTail, line: line)
            if line.contains("已复用运行中的 Memory Hub") {
                wasReused = true
            }
            if !readyDelivered, let parsed = Self.parseReadyURL(from: line) {
                readyURL = parsed
                readyDelivered = true
                cancelTimerLocked()
                outcomeToDeliver = .ready(url: parsed, wasReused: wasReused)
            }
        }
        lock.unlock()

        if let outcome = outcomeToDeliver {
            finishStartup(outcome)
        }
    }

    private func handleStartupTimeout() {
        var detail = ""
        var shouldTerminate = false
        var procToStop: Process?

        lock.lock()
        if readyDelivered || stopping {
            lock.unlock()
            return
        }
        stopping = true
        cancelTimerLocked()
        detail = diagnosticTextLocked()
        procToStop = process
        shouldTerminate = !wasReused && (procToStop?.isRunning == true)
        lock.unlock()

        if let proc = procToStop, shouldTerminate {
            let pid = proc.processIdentifier
            proc.terminate()
            let waitResult = terminationSemaphore?.wait(timeout: .now() + 2.0) ?? .success
            if waitResult == .timedOut && proc.isRunning {
                let children = Self.listChildPIDs(parentPID: pid)
                for childPID in children where childPID > 0 {
                    kill(childPID, SIGKILL)
                }
                kill(pid, SIGKILL)
            }
        }

        closePipes()
        let message = detail.isEmpty
            ? "等待 Memory Hub 本机服务就绪超时。\n\n已停止本次启动进程。请检查端口是否被占用，或稍后重试。"
            : "等待 Memory Hub 本机服务就绪超时。\n\n已停止本次启动进程。\n\(detail)"
        finishStartup(.failed(message: message))
    }

    private func handleTermination(status: Int32, reason: Process.TerminationReason) {
        var startupFailure: ServerStartOutcome?
        var unexpectedMessage: String?
        var unexpectedCallback: ((String) -> Void)?

        lock.lock()
        cancelTimerLocked()
        let isStopping = stopping
        let isReady = readyDelivered
        let reused = wasReused
        let detail = diagnosticTextLocked()

        if !isStopping && !isReady {
            let text = detail.isEmpty
                ? "Memory Hub 服务启动失败（退出码 \(status)）。"
                : detail
            startupFailure = .failed(message: text)
        } else if !isStopping && isReady && !reused && (status != 0 || reason == .uncaughtSignal) {
            unexpectedMessage = detail.isEmpty
                ? "Memory Hub 本机服务已意外退出（退出码 \(status)）。"
                : "Memory Hub 本机服务已意外退出（退出码 \(status)）。\n\n\(detail)"
            unexpectedCallback = onUnexpectedExit
        }
        lock.unlock()

        if let failure = startupFailure {
            finishStartup(failure)
        }
        if let message = unexpectedMessage, let callback = unexpectedCallback {
            callback(message)
        }
    }

    private func finishStartup(_ outcome: ServerStartOutcome) {
        lock.lock()
        let callback = startupCompletion
        startupCompletion = nil
        lock.unlock()
        callback?(outcome)
    }

    private func cancelTimer() {
        lock.lock()
        cancelTimerLocked()
        lock.unlock()
    }

    private func cancelTimerLocked() {
        startupTimer?.cancel()
        startupTimer = nil
    }

    private func closePipes() {
        lock.lock()
        let outPipe = stdoutPipe
        let errPipe = stderrPipe
        stdoutPipe = nil
        stderrPipe = nil
        lock.unlock()

        outPipe?.fileHandleForReading.readabilityHandler = nil
        errPipe?.fileHandleForReading.readabilityHandler = nil
        try? outPipe?.fileHandleForReading.close()
        try? errPipe?.fileHandleForReading.close()
    }

    private func diagnosticTextLocked() -> String {
        let err = stderrTail.trimmingCharacters(in: .whitespacesAndNewlines)
        if !err.isEmpty {
            return err
        }
        return stdoutTail.trimmingCharacters(in: .whitespacesAndNewlines)
    }

    private static func drainLines(from buffer: inout Data) -> [String] {
        var lines: [String] = []
        while let newlineIndex = buffer.firstIndex(of: 0x0A) {
            let lineData = buffer.subdata(in: buffer.startIndex..<newlineIndex)
            buffer.removeSubrange(buffer.startIndex...newlineIndex)
            lines.append(String(decoding: lineData, as: UTF8.self))
        }
        return lines
    }

    private static func appendTail(_ tail: inout String, line: String) {
        if !tail.isEmpty {
            tail.append("\n")
        }
        tail.append(line)
        if tail.count > maxDiagnosticChars {
            let dropCount = tail.count - maxDiagnosticChars
            tail.removeFirst(dropCount)
        }
    }

    private static func listChildPIDs(parentPID: pid_t) -> [pid_t] {
        let estimated = procListChildPIDs(parentPID, nil, 0)
        if estimated <= 0 {
            return []
        }
        let capacity = Int(estimated) + 8
        var pids = [pid_t](repeating: 0, count: capacity)
        let actualCount = pids.withUnsafeMutableBytes { rawBuffer -> Int32 in
            procListChildPIDs(parentPID, rawBuffer.baseAddress, Int32(rawBuffer.count))
        }
        if actualCount <= 0 {
            return []
        }
        let count = min(Int(actualCount), pids.count)
        return Array(pids.prefix(count)).filter { $0 > 0 }
    }
}

private final class MemoryHubWindow: NSWindow {
    var onZoomInShortcut: (() -> Void)?

    override func performKeyEquivalent(with event: NSEvent) -> Bool {
        let flags = event.modifierFlags.intersection(.deviceIndependentFlagsMask)
        if flags.contains(.command),
           !flags.contains(.option),
           !flags.contains(.control),
           event.charactersIgnoringModifiers == "+" {
            onZoomInShortcut?()
            return true
        }
        return super.performKeyEquivalent(with: event)
    }
}

private final class AppDelegate: NSObject, NSApplicationDelegate, NSWindowDelegate, WKNavigationDelegate, WKUIDelegate, WKDownloadDelegate {
    private var serverManager: ServerProcessManager?
    private var mainWindow: MemoryHubWindow?
    private var webView: WKWebView?
    private var allowedOriginURL: URL?
    private var activeDownloads: [ObjectIdentifier: WKDownload] = [:]
    private var sigtermSource: DispatchSourceSignal?
    private var isTerminating = false
    private var hideAfterExitingFullScreen = false
    private var hasNotifiedUnexpectedExit = false
    private var terminationReplySent = false

    func applicationDidFinishLaunching(_ notification: Notification) {
        NSApp.setActivationPolicy(.regular)
        installMainMenu()
        installSignalHandler()

        guard let appDirectory = Bundle.main.resourceURL?.appendingPathComponent("app", isDirectory: true) else {
            showErrorAndQuit(title: "Memory Hub 启动失败", message: "无法定位应用资源目录 Contents/Resources/app。")
            return
        }

        let manager = ServerProcessManager(appDirectory: appDirectory)
        manager.onUnexpectedExit = { [weak self] message in
            DispatchQueue.main.async {
                self?.handleUnexpectedServerExit(message)
            }
        }
        self.serverManager = manager

        manager.start { [weak self] outcome in
            DispatchQueue.main.async {
                guard let self = self, !self.isTerminating else { return }
                switch outcome {
                case .ready(let url, _):
                    self.allowedOriginURL = url
                    self.openMainWindow(url: url)
                case .failed(let message):
                    self.showErrorAndQuit(title: "Memory Hub 启动失败", message: message)
                }
            }
        }
    }

    func applicationShouldHandleReopen(_ sender: NSApplication, hasVisibleWindows flag: Bool) -> Bool {
        if !flag {
            showMainWindow()
        }
        return true
    }

    func applicationShouldTerminate(_ sender: NSApplication) -> NSApplication.TerminateReply {
        if terminationReplySent {
            return .terminateNow
        }
        isTerminating = true

        guard let manager = serverManager, manager.needsTermination else {
            terminationReplySent = true
            return .terminateNow
        }

        manager.stopGracefully { [weak self] in
            DispatchQueue.main.async {
                guard let self = self, !self.terminationReplySent else { return }
                self.terminationReplySent = true
                sender.reply(toApplicationShouldTerminate: true)
            }
        }
        return .terminateLater
    }

    func applicationWillTerminate(_ notification: Notification) {
        sigtermSource?.cancel()
        sigtermSource = nil
    }

    func windowShouldClose(_ sender: NSWindow) -> Bool {
        if isTerminating {
            return true
        }
        if sender.styleMask.contains(.fullScreen) {
            hideAfterExitingFullScreen = true
            sender.toggleFullScreen(nil)
        } else {
            sender.orderOut(nil)
        }
        return false
    }

    func windowDidExitFullScreen(_ notification: Notification) {
        if hideAfterExitingFullScreen && !isTerminating {
            hideAfterExitingFullScreen = false
            mainWindow?.orderOut(nil)
        }
    }

    // MARK: - Window and WebView Setup

    private func openMainWindow(url: URL) {
        let bgColor = NSColor(name: nil) { appearance in
            if appearance.bestMatch(from: [.darkAqua, .aqua]) == .darkAqua {
                return NSColor(srgbRed: 0x20 / 255.0, green: 0x20 / 255.0, blue: 0x1F / 255.0, alpha: 1.0)
            }
            return NSColor(srgbRed: 0xFE / 255.0, green: 0xFD / 255.0, blue: 0xFB / 255.0, alpha: 1.0)
        }

        let visibleFrame = NSScreen.main?.visibleFrame ?? NSRect(x: 0, y: 0, width: 1440, height: 900)
        let initialWidth = min(1280, max(720, floor(visibleFrame.width * 0.9)))
        let initialHeight = min(820, max(520, floor(visibleFrame.height * 0.9)))
        let contentRect = NSRect(x: 0, y: 0, width: initialWidth, height: initialHeight)

        let window = MemoryHubWindow(
            contentRect: contentRect,
            styleMask: [.titled, .closable, .miniaturizable, .resizable, .fullSizeContentView],
            backing: .buffered,
            defer: false
        )
        window.title = "Memory Hub"
        window.titleVisibility = .hidden
        window.titlebarAppearsTransparent = true
        window.titlebarSeparatorStyle = .none
        window.isMovableByWindowBackground = false
        window.isReleasedWhenClosed = false
        window.backgroundColor = bgColor
        window.minSize = NSSize(width: 720, height: 520)
        window.collectionBehavior = [.fullScreenPrimary]
        window.delegate = self
        window.onZoomInShortcut = { [weak self] in
            self?.zoomIn(nil)
        }

        let configuration = WKWebViewConfiguration()
        configuration.defaultWebpagePreferences.allowsContentJavaScript = true
        configuration.preferences.isElementFullscreenEnabled = true
        configuration.preferences.javaScriptCanOpenWindowsAutomatically = false

        let initScript = WKUserScript(
            source: Self.buildDesktopInitScript(originURL: url),
            injectionTime: .atDocumentStart,
            forMainFrameOnly: true
        )
        configuration.userContentController.addUserScript(initScript)

        let view = WKWebView(frame: window.contentView?.bounds ?? contentRect, configuration: configuration)
        view.autoresizingMask = [.width, .height]
        view.allowsBackForwardNavigationGestures = false
        view.allowsMagnification = true
        view.underPageBackgroundColor = bgColor
        view.navigationDelegate = self
        view.uiDelegate = self

        window.contentView?.addSubview(view)
        window.center()
        window.makeKeyAndOrderFront(nil)
        NSApp.activate(ignoringOtherApps: true)

        self.mainWindow = window
        self.webView = view

        view.load(URLRequest(url: url))
    }

    private func showMainWindow() {
        guard let window = mainWindow else {
            if let url = allowedOriginURL {
                openMainWindow(url: url)
            }
            return
        }
        hideAfterExitingFullScreen = false
        if window.isMiniaturized {
            window.deminiaturize(nil)
        }
        window.makeKeyAndOrderFront(nil)
        NSApp.activate(ignoringOtherApps: true)
    }

    private static func buildDesktopInitScript(originURL: URL) -> String {
        let port = originURL.port ?? 4177
        let origin = "http://127.0.0.1:\(port)"
        return """
(function () {
  try {
    if (window.top !== window.self) return;
    if (window.location.origin !== '\(origin)') return;
    function applyDesktopFlag() {
      if (document.documentElement) {
        document.documentElement.dataset.desktop = 'macos';
        return true;
      }
      return false;
    }
    if (!applyDesktopFlag()) {
      var observer = new MutationObserver(function () {
        if (applyDesktopFlag()) observer.disconnect();
      });
      observer.observe(document, { childList: true });
      document.addEventListener('DOMContentLoaded', function () {
        applyDesktopFlag();
        observer.disconnect();
      }, { once: true });
    }
  } catch (e) {}
})();
"""
    }

    // MARK: - Menu and Actions

    private func installMainMenu() {
        let mainMenu = NSMenu()

        let appMenuItem = NSMenuItem()
        let appMenu = NSMenu()
        appMenu.addItem(withTitle: "关于 Memory Hub", action: #selector(NSApplication.orderFrontStandardAboutPanel(_:)), keyEquivalent: "")
        appMenu.addItem(.separator())
        appMenu.addItem(withTitle: "隐藏 Memory Hub", action: #selector(NSApplication.hide(_:)), keyEquivalent: "h")
        let hideOthersItem = appMenu.addItem(withTitle: "隐藏其他", action: #selector(NSApplication.hideOtherApplications(_:)), keyEquivalent: "h")
        hideOthersItem.keyEquivalentModifierMask = [.command, .option]
        appMenu.addItem(withTitle: "全部显示", action: #selector(NSApplication.unhideAllApplications(_:)), keyEquivalent: "")
        appMenu.addItem(.separator())
        appMenu.addItem(withTitle: "退出 Memory Hub", action: #selector(NSApplication.terminate(_:)), keyEquivalent: "q")
        appMenuItem.submenu = appMenu
        mainMenu.addItem(appMenuItem)

        let editMenuItem = NSMenuItem()
        let editMenu = NSMenu(title: "编辑")
        editMenu.addItem(withTitle: "撤销", action: Selector(("undo:")), keyEquivalent: "z")
        let redoItem = editMenu.addItem(withTitle: "重做", action: Selector(("redo:")), keyEquivalent: "z")
        redoItem.keyEquivalentModifierMask = [.command, .shift]
        editMenu.addItem(.separator())
        editMenu.addItem(withTitle: "剪切", action: #selector(NSText.cut(_:)), keyEquivalent: "x")
        editMenu.addItem(withTitle: "拷贝", action: #selector(NSText.copy(_:)), keyEquivalent: "c")
        editMenu.addItem(withTitle: "粘贴", action: #selector(NSText.paste(_:)), keyEquivalent: "v")
        editMenu.addItem(withTitle: "删除", action: #selector(NSText.delete(_:)), keyEquivalent: "")
        editMenu.addItem(withTitle: "全选", action: #selector(NSText.selectAll(_:)), keyEquivalent: "a")
        editMenuItem.submenu = editMenu
        mainMenu.addItem(editMenuItem)

        let viewMenuItem = NSMenuItem()
        let viewMenu = NSMenu(title: "显示")
        let reloadItem = viewMenu.addItem(withTitle: "重新加载", action: #selector(reloadPage(_:)), keyEquivalent: "r")
        reloadItem.target = self
        viewMenu.addItem(.separator())
        let actualSizeItem = viewMenu.addItem(withTitle: "实际大小", action: #selector(resetZoom(_:)), keyEquivalent: "0")
        actualSizeItem.target = self
        let zoomInItem = viewMenu.addItem(withTitle: "放大", action: #selector(zoomIn(_:)), keyEquivalent: "=")
        zoomInItem.target = self
        let zoomOutItem = viewMenu.addItem(withTitle: "缩小", action: #selector(zoomOut(_:)), keyEquivalent: "-")
        zoomOutItem.target = self
        viewMenu.addItem(.separator())
        let fullScreenItem = viewMenu.addItem(withTitle: "切换全屏", action: #selector(NSWindow.toggleFullScreen(_:)), keyEquivalent: "f")
        fullScreenItem.keyEquivalentModifierMask = [.command, .control]
        viewMenuItem.submenu = viewMenu
        mainMenu.addItem(viewMenuItem)

        let windowMenuItem = NSMenuItem()
        let windowMenu = NSMenu(title: "窗口")
        windowMenu.addItem(withTitle: "最小化", action: #selector(NSWindow.performMiniaturize(_:)), keyEquivalent: "m")
        windowMenu.addItem(withTitle: "缩放", action: #selector(NSWindow.performZoom(_:)), keyEquivalent: "")
        windowMenu.addItem(withTitle: "关闭窗口", action: #selector(NSWindow.performClose(_:)), keyEquivalent: "w")
        windowMenu.addItem(.separator())
        windowMenu.addItem(withTitle: "前置全部窗口", action: #selector(NSApplication.arrangeInFront(_:)), keyEquivalent: "")
        windowMenuItem.submenu = windowMenu
        mainMenu.addItem(windowMenuItem)

        NSApp.mainMenu = mainMenu
        NSApp.windowsMenu = windowMenu
    }

    @objc private func reloadPage(_ sender: Any?) {
        guard let view = webView else { return }
        if let current = view.url, isAllowedLocalURL(current) {
            view.reload()
        } else if let origin = allowedOriginURL {
            view.load(URLRequest(url: origin))
        }
    }

    @objc private func resetZoom(_ sender: Any?) {
        webView?.pageZoom = 1.0
    }

    @objc private func zoomIn(_ sender: Any?) {
        guard let view = webView else { return }
        view.pageZoom = min(view.pageZoom + 0.1, 3.0)
    }

    @objc private func zoomOut(_ sender: Any?) {
        guard let view = webView else { return }
        view.pageZoom = max(view.pageZoom - 0.1, 0.5)
    }

    private func installSignalHandler() {
        signal(SIGTERM, SIG_IGN)
        let source = DispatchSource.makeSignalSource(signal: SIGTERM, queue: .main)
        source.setEventHandler {
            NSApp.terminate(nil)
        }
        source.resume()
        sigtermSource = source
    }

    // MARK: - Origin Policy

    private func isAllowedLocalURL(_ url: URL) -> Bool {
        guard let allowed = allowedOriginURL,
              let allowedPort = allowed.port else {
            return false
        }
        return url.scheme?.lowercased() == "http" &&
               url.host == "127.0.0.1" &&
               url.port == allowedPort &&
               url.user == nil &&
               url.password == nil
    }

    private func isAllowedDownloadURL(_ url: URL) -> Bool {
        if isAllowedLocalURL(url) {
            return true
        }
        guard url.scheme?.lowercased() == "blob" else {
            return false
        }
        let prefix = "blob:"
        guard url.absoluteString.lowercased().hasPrefix(prefix),
              let innerURL = URL(string: String(url.absoluteString.dropFirst(prefix.count))) else {
            return false
        }
        return isAllowedLocalURL(innerURL)
    }

    // MARK: - WKNavigationDelegate

    func webView(
        _ webView: WKWebView,
        decidePolicyFor navigationAction: WKNavigationAction,
        decisionHandler: @escaping (WKNavigationActionPolicy) -> Void
    ) {
        guard let url = navigationAction.request.url else {
            decisionHandler(.cancel)
            return
        }

        if navigationAction.shouldPerformDownload {
            decisionHandler(isAllowedDownloadURL(url) ? .download : .cancel)
            return
        }

        if url.absoluteString.caseInsensitiveCompare("about:blank") == .orderedSame {
            decisionHandler(.allow)
            return
        }

        if isAllowedLocalURL(url) {
            decisionHandler(.allow)
            return
        }

        decisionHandler(.cancel)
    }

    func webView(
        _ webView: WKWebView,
        decidePolicyFor navigationResponse: WKNavigationResponse,
        decisionHandler: @escaping (WKNavigationResponsePolicy) -> Void
    ) {
        guard let url = navigationResponse.response.url else {
            decisionHandler(.cancel)
            return
        }

        if !navigationResponse.canShowMIMEType {
            decisionHandler(isAllowedDownloadURL(url) ? .download : .cancel)
            return
        }

        if url.absoluteString.caseInsensitiveCompare("about:blank") == .orderedSame || isAllowedLocalURL(url) {
            decisionHandler(.allow)
            return
        }

        decisionHandler(.cancel)
    }

    func webView(_ webView: WKWebView, navigationAction: WKNavigationAction, didBecome download: WKDownload) {
        download.delegate = self
        activeDownloads[ObjectIdentifier(download)] = download
    }

    func webView(_ webView: WKWebView, navigationResponse: WKNavigationResponse, didBecome download: WKDownload) {
        download.delegate = self
        activeDownloads[ObjectIdentifier(download)] = download
    }

    func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) {
        let nsError = error as NSError
        if nsError.domain == NSURLErrorDomain && nsError.code == NSURLErrorCancelled {
            return
        }
        if nsError.domain == "WebKitErrorDomain" && nsError.code == 102 {
            return
        }
        showAlert(title: "页面加载失败", message: error.localizedDescription, style: .warning)
    }

    func webViewWebContentProcessDidTerminate(_ webView: WKWebView) {
        guard !isTerminating, let origin = allowedOriginURL else { return }
        webView.load(URLRequest(url: origin))
    }

    // MARK: - WKDownloadDelegate

    func download(
        _ download: WKDownload,
        decideDestinationUsing response: URLResponse,
        suggestedFilename: String,
        completionHandler: @escaping (URL?) -> Void
    ) {
        let rawName = (suggestedFilename as NSString).lastPathComponent
        let safeName = (rawName.isEmpty || rawName == "." || rawName == "..") ? "download" : rawName

        let panel = NSSavePanel()
        panel.canCreateDirectories = true
        panel.nameFieldStringValue = safeName
        panel.directoryURL = FileManager.default.urls(for: .downloadsDirectory, in: .userDomainMask).first

        let handleChoice: (NSApplication.ModalResponse) -> Void = { [weak self] result in
            if result == .OK, let destination = panel.url {
                completionHandler(destination)
            } else {
                self?.activeDownloads.removeValue(forKey: ObjectIdentifier(download))
                completionHandler(nil)
            }
        }

        if let window = mainWindow, window.isVisible {
            panel.beginSheetModal(for: window, completionHandler: handleChoice)
        } else {
            handleChoice(panel.runModal())
        }
    }

    func downloadDidFinish(_ download: WKDownload) {
        activeDownloads.removeValue(forKey: ObjectIdentifier(download))
    }

    func download(_ download: WKDownload, didFailWithError error: Error, resumeData: Data?) {
        activeDownloads.removeValue(forKey: ObjectIdentifier(download))
        let nsError = error as NSError
        if nsError.domain == NSURLErrorDomain && nsError.code == NSURLErrorCancelled {
            return
        }
        showAlert(title: "下载失败", message: error.localizedDescription, style: .warning)
    }

    // MARK: - WKUIDelegate

    func webView(
        _ webView: WKWebView,
        createWebViewWith configuration: WKWebViewConfiguration,
        for navigationAction: WKNavigationAction,
        windowFeatures: WKWindowFeatures
    ) -> WKWebView? {
        if let url = navigationAction.request.url, isAllowedLocalURL(url) {
            webView.load(navigationAction.request)
        }
        return nil
    }

    func webView(
        _ webView: WKWebView,
        runOpenPanelWith parameters: WKOpenPanelParameters,
        initiatedByFrame frame: WKFrameInfo,
        completionHandler: @escaping ([URL]?) -> Void
    ) {
        let panel = NSOpenPanel()
        panel.canChooseFiles = true
        panel.canChooseDirectories = parameters.allowsDirectories
        panel.allowsMultipleSelection = parameters.allowsMultipleSelection

        let handleChoice: (NSApplication.ModalResponse) -> Void = { result in
            if result == .OK {
                completionHandler(panel.urls)
            } else {
                completionHandler(nil)
            }
        }

        if let window = mainWindow, window.isVisible {
            panel.beginSheetModal(for: window, completionHandler: handleChoice)
        } else {
            handleChoice(panel.runModal())
        }
    }

    func webView(
        _ webView: WKWebView,
        runJavaScriptAlertPanelWithMessage message: String,
        initiatedByFrame frame: WKFrameInfo,
        completionHandler: @escaping () -> Void
    ) {
        let alert = NSAlert()
        alert.messageText = "Memory Hub"
        alert.informativeText = message
        alert.addButton(withTitle: "确定")
        presentAlert(alert) { _ in
            completionHandler()
        }
    }

    func webView(
        _ webView: WKWebView,
        runJavaScriptConfirmPanelWithMessage message: String,
        initiatedByFrame frame: WKFrameInfo,
        completionHandler: @escaping (Bool) -> Void
    ) {
        let alert = NSAlert()
        alert.messageText = "Memory Hub"
        alert.informativeText = message
        alert.addButton(withTitle: "确定")
        alert.addButton(withTitle: "取消")
        presentAlert(alert) { response in
            completionHandler(response == .alertFirstButtonReturn)
        }
    }

    func webView(
        _ webView: WKWebView,
        runJavaScriptTextInputPanelWithMessage prompt: String,
        defaultText: String?,
        initiatedByFrame frame: WKFrameInfo,
        completionHandler: @escaping (String?) -> Void
    ) {
        let alert = NSAlert()
        alert.messageText = "Memory Hub"
        alert.informativeText = prompt
        alert.addButton(withTitle: "确定")
        alert.addButton(withTitle: "取消")

        let input = NSTextField(frame: NSRect(x: 0, y: 0, width: 280, height: 24))
        input.stringValue = defaultText ?? ""
        alert.accessoryView = input
        alert.window.initialFirstResponder = input

        presentAlert(alert) { response in
            completionHandler(response == .alertFirstButtonReturn ? input.stringValue : nil)
        }
    }

    // MARK: - Alerts

    private func handleUnexpectedServerExit(_ message: String) {
        guard !isTerminating, !hasNotifiedUnexpectedExit else { return }
        hasNotifiedUnexpectedExit = true
        showErrorAndQuit(title: "Memory Hub 服务已退出", message: message)
    }

    private func showErrorAndQuit(title: String, message: String) {
        isTerminating = true
        let alert = NSAlert()
        alert.alertStyle = .critical
        alert.messageText = title
        alert.informativeText = message
        alert.addButton(withTitle: "退出")
        alert.runModal()
        terminationReplySent = true
        NSApp.terminate(nil)
    }

    private func showAlert(title: String, message: String, style: NSAlert.Style) {
        let alert = NSAlert()
        alert.alertStyle = style
        alert.messageText = title
        alert.informativeText = message
        alert.addButton(withTitle: "确定")
        presentAlert(alert) { _ in }
    }

    private func presentAlert(_ alert: NSAlert, completion: @escaping (NSApplication.ModalResponse) -> Void) {
        if let window = mainWindow, window.isVisible {
            alert.beginSheetModal(for: window, completionHandler: completion)
        } else {
            completion(alert.runModal())
        }
    }
}

let application = NSApplication.shared
private let delegate = AppDelegate()
application.delegate = delegate
application.run()
