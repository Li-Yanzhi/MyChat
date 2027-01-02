import AppKit
import WebKit

extension Desktop: WKNavigationDelegate, WKUIDelegate {
    private func pdfPreview(_ url: URL?) -> Bool {
        guard let url, owned(url), url.query == "preview=1" else { return false }
        return url.path.range(of: #"\A/api/file/f_[a-zA-Z0-9_-]{32}\z"#, options: .regularExpression) != nil
    }

#if SMOKE_TEST
    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
        smoke.run(self)
    }
#endif
    func webView(_ webView: WKWebView, decidePolicyFor action: WKNavigationAction,
                 decisionHandler: @escaping (WKNavigationActionPolicy) -> Void) {
        guard let url = action.request.url else { return decisionHandler(.cancel) }
        if action.shouldPerformDownload {
            let ownBlob = url.scheme == "blob" && owned(URL(string: String(url.absoluteString.dropFirst(5))))
            return decisionHandler((ownBlob || owned(url)) ? .download : .cancel)
        }
        let allow = (owned(url) && url.path == "/" && action.targetFrame?.isMainFrame == true)
            || (action.targetFrame?.isMainFrame == false && pdfPreview(url))
        decisionHandler(allow ? .allow : .cancel)
    }

    func webView(_ webView: WKWebView, decidePolicyFor response: WKNavigationResponse,
                 decisionHandler: @escaping (WKNavigationResponsePolicy) -> Void) {
        guard owned(response.response.url) else { return decisionHandler(.cancel) }
        if !response.isForMainFrame {
            let allowed = pdfPreview(response.response.url) && response.response.mimeType == "application/pdf"
            return decisionHandler(allowed && response.canShowMIMEType ? .allow : .cancel)
        }
        decisionHandler(response.canShowMIMEType ? .allow : .download)
    }

    func webView(_ webView: WKWebView, navigationAction: WKNavigationAction, didBecome download: WKDownload) {
        download.delegate = self
    }

    func webView(_ webView: WKWebView, navigationResponse: WKNavigationResponse, didBecome download: WKDownload) {
        download.delegate = self
    }

    func webViewWebContentProcessDidTerminate(_ webView: WKWebView) {
#if SMOKE_TEST
        finishTest(false, "FAIL WebKit renderer terminated")
#else
        loadHome()
#endif
    }

    func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) {
        guard (error as NSError).code != NSURLErrorCancelled else { return }
#if SMOKE_TEST
        finishTest(false, "FAIL WebKit navigation")
#else
        let alert = NSAlert()
        alert.messageText = String(localized: "connection.failed")
        alert.informativeText = String(localized: "connection.hint")
        alert.addButton(withTitle: String(localized: "button.retry"))
        let isMain = NSApp.delegate === self
        alert.addButton(withTitle: isMain ? String(localized: "button.quit") : String(localized: "menu.closeWindow"))
        alert.beginSheetModal(for: window) { [weak self] result in
            if result == .alertFirstButtonReturn { self?.loadHome() }
            else if isMain { NSApp.terminate(nil) }
            else { self?.window.close() }
        }
#endif
    }

    func webView(_ webView: WKWebView, runOpenPanelWith parameters: WKOpenPanelParameters,
                 initiatedByFrame frame: WKFrameInfo, completionHandler: @escaping ([URL]?) -> Void) {
        guard frame.isMainFrame, owned(webView.url) else { return completionHandler(nil) }
        let panel = NSOpenPanel()
        panel.canChooseFiles = true
        panel.canChooseDirectories = parameters.allowsDirectories
        panel.allowsMultipleSelection = parameters.allowsMultipleSelection
        panel.prompt = String(localized: "button.choose")
        panel.beginSheetModal(for: window) { result in
            completionHandler(result == .OK ? panel.urls : nil)
        }
    }

    func webView(_ webView: WKWebView, runJavaScriptAlertPanelWithMessage message: String,
                 initiatedByFrame frame: WKFrameInfo, completionHandler: @escaping () -> Void) {
        let alert = NSAlert()
        alert.messageText = message
        alert.addButton(withTitle: String(localized: "button.ok"))
        alert.beginSheetModal(for: window) { _ in completionHandler() }
    }

    func webView(_ webView: WKWebView, runJavaScriptConfirmPanelWithMessage message: String,
                 initiatedByFrame frame: WKFrameInfo, completionHandler: @escaping (Bool) -> Void) {
        let alert = NSAlert()
        alert.messageText = message
        alert.addButton(withTitle: String(localized: "button.confirm"))
        alert.addButton(withTitle: String(localized: "button.cancel"))
        alert.beginSheetModal(for: window) { result in completionHandler(result == .alertFirstButtonReturn) }
    }

    func webView(_ webView: WKWebView, runJavaScriptTextInputPanelWithPrompt prompt: String, defaultText: String?,
                 initiatedByFrame frame: WKFrameInfo, completionHandler: @escaping (String?) -> Void) {
        let alert = NSAlert()
        alert.messageText = prompt
        let field = NSTextField(frame: NSRect(x: 0, y: 0, width: 320, height: 24))
        field.stringValue = defaultText ?? ""
        alert.accessoryView = field
        alert.window.initialFirstResponder = field
        alert.addButton(withTitle: String(localized: "button.confirm"))
        alert.addButton(withTitle: String(localized: "button.cancel"))
        alert.beginSheetModal(for: window) { result in
            completionHandler(result == .alertFirstButtonReturn ? field.stringValue : nil)
        }
    }

    func webView(_ webView: WKWebView, requestMediaCapturePermissionFor origin: WKSecurityOrigin,
                 initiatedByFrame frame: WKFrameInfo, type: WKMediaCaptureType,
                 decisionHandler: @escaping (WKPermissionDecision) -> Void) {
        guard frame.isMainFrame, owned(webView.url), origin.host == home.host, origin.protocol == "https" else { return decisionHandler(.deny) }
        decisionHandler(.prompt)
    }
}

extension Desktop: WKDownloadDelegate {
    func download(_ download: WKDownload, decideDestinationUsing response: URLResponse, suggestedFilename: String,
                  completionHandler: @escaping (URL?) -> Void) {
        let panel = NSSavePanel()
        panel.canCreateDirectories = true
        panel.isExtensionHidden = false
        panel.nameFieldStringValue = (suggestedFilename as NSString).lastPathComponent
        panel.beginSheetModal(for: NSApp.keyWindow ?? window) { [weak self] result in
            guard let self, result == .OK, let final = panel.url else { return completionHandler(nil) }
            // WKDownload requires a nonexistent destination. Keep the original intact until success.
            let working = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
            self.downloads[ObjectIdentifier(download)] = (working, final)
            completionHandler(working)
        }
    }

    func download(_ download: WKDownload, willPerformHTTPRedirection response: HTTPURLResponse, newRequest request: URLRequest,
                  decisionHandler: @escaping (WKDownload.RedirectPolicy) -> Void) {
        decisionHandler(owned(request.url) ? .allow : .cancel)
    }

    func downloadDidFinish(_ download: WKDownload) {
        guard let (working, final) = downloads.removeValue(forKey: ObjectIdentifier(download)) else { return }
        let manager = FileManager.default
        do {
            if manager.fileExists(atPath: final.path) {
                _ = try manager.replaceItemAt(final, withItemAt: working)
            } else {
                try manager.moveItem(at: working, to: final)
            }
        } catch {
            try? manager.removeItem(at: working)
            NSAlert(error: error).beginSheetModal(for: window)
        }
    }

    func download(_ download: WKDownload, didFailWithError error: Error, resumeData: Data?) {
        guard let transfer = downloads.removeValue(forKey: ObjectIdentifier(download)) else { return }
        try? FileManager.default.removeItem(at: transfer.working)
        NSAlert(error: error).beginSheetModal(for: window)
    }
}
