import AppKit
import WebKit

extension Desktop {
    func installMenus() {
        let bar = NSMenu()
        func menu(_ name: String) -> NSMenu {
            let submenu = NSMenu(title: name)
            bar.addItem(withTitle: name, action: nil, keyEquivalent: "").submenu = submenu
            return submenu
        }
        @discardableResult
        func add(_ menu: NSMenu, _ title: String.LocalizationValue, _ action: Selector, _ key: String = "",
                 _ modifiers: NSEvent.ModifierFlags = [.command], target: AnyObject? = nil) -> NSMenuItem {
            let item = menu.addItem(withTitle: String(localized: title), action: action, keyEquivalent: key)
            item.keyEquivalentModifierMask = modifiers
            item.target = target
            return item
        }
        func command(_ menu: NSMenu, _ title: String.LocalizationValue, _ name: String, _ key: String) {
            add(menu, title, #selector(runCommand(_:)), key, target: self).representedObject = name
        }
        let app = menu("MyChat")
        add(app, "menu.about", #selector(NSApplication.orderFrontStandardAboutPanel(_:)))
        app.addItem(.separator())
        command(app, "menu.checkUpdates", "checkUpdates", "")
        command(app, "menu.logout", "logout", "")
        command(app, "menu.settings", "settings", ",")
        app.addItem(.separator())
        let services = NSMenu(title: String(localized: "menu.services"))
        app.addItem(withTitle: services.title, action: nil, keyEquivalent: "").submenu = services
        NSApp.servicesMenu = services
        app.addItem(.separator())
        add(app, "menu.hide", #selector(NSApplication.hide(_:)), "h")
        add(app, "menu.hideOthers", #selector(NSApplication.hideOtherApplications(_:)), "h", [.command, .option])
        add(app, "menu.showAll", #selector(NSApplication.unhideAllApplications(_:)))
        app.addItem(.separator())
        add(app, "menu.quit", #selector(NSApplication.terminate(_:)), "q")

        let chat = menu(String(localized: "menu.chat"))
        command(chat, "menu.addFriend", "addFriend", "d")
        command(chat, "menu.capture", "capture", "j")
        command(chat, "menu.newChat", "new", "n")
        add(chat, "menu.openChatWindow", #selector(runCommand(_:)), "o", [.command, .option],
            target: self).representedObject = "openChatWindow"
        command(chat, "menu.search", "search", "f")
        chat.addItem(.separator())
        add(chat, "menu.closeWindow", #selector(NSWindow.performClose(_:)), "w")

        let edit = menu(String(localized: "menu.edit"))
        add(edit, "menu.undo", Selector(("undo:")), "z")
        add(edit, "menu.redo", Selector(("redo:")), "z", [.command, .shift])
        edit.addItem(.separator())
        add(edit, "menu.cut", #selector(NSText.cut(_:)), "x")
        add(edit, "menu.copy", #selector(NSText.copy(_:)), "c")
        add(edit, "menu.paste", #selector(NSText.paste(_:)), "v")
        add(edit, "menu.selectAll", #selector(NSText.selectAll(_:)), "a")
        edit.addItem(.separator())
        add(edit, "menu.emoji", #selector(NSApplication.orderFrontCharacterPalette(_:)), " ", [.control, .command])

        let view = menu(String(localized: "menu.view"))
        command(view, "menu.zoomIn", "zoomIn", "=")
        command(view, "menu.zoomOut", "zoomOut", "-")
        command(view, "menu.resetZoom", "resetZoom", "0")
        view.addItem(.separator())
        add(view, "menu.fullScreen", #selector(NSWindow.toggleFullScreen(_:)), "f", [.command, .control])

        let windows = menu(String(localized: "menu.window"))
        add(windows, "menu.minimize", #selector(NSWindow.performMiniaturize(_:)), "m")
        add(windows, "menu.zoom", #selector(NSWindow.performZoom(_:)))
        windows.addItem(.separator())
        add(windows, "menu.showMain", #selector(showWindow), "1", target: self)
        NSApp.windowsMenu = windows
        NSApp.mainMenu = bar
    }

    @objc private func runCommand(_ sender: NSMenuItem) {
        guard let name = sender.representedObject as? String else { return }
        let target = NSApp.keyWindow?.delegate as? Desktop ?? self
        target.showWindow()
        switch name {
        case "zoomIn": target.web.pageZoom = min(1.6, target.web.pageZoom + 0.1)
        case "zoomOut": target.web.pageZoom = max(0.7, target.web.pageZoom - 0.1)
        case "resetZoom": target.web.pageZoom = 1
        case "checkUpdates": showWindow(); dispatch("mychat", name)
        default: target.dispatch("mychat", name)
        }
    }
}
