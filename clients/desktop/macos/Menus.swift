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
        func add(_ menu: NSMenu, _ title: String, _ action: Selector, _ key: String = "",
                 _ modifiers: NSEvent.ModifierFlags = [.command], target: AnyObject? = nil) -> NSMenuItem {
            let item = menu.addItem(withTitle: title, action: action, keyEquivalent: key)
            item.keyEquivalentModifierMask = modifiers
            item.target = target
            return item
        }
        func command(_ menu: NSMenu, _ title: String, _ name: String, _ key: String) {
            add(menu, title, #selector(runCommand(_:)), key, target: self).representedObject = name
        }
        let app = menu("MyChat")
        add(app, "关于 MyChat", #selector(NSApplication.orderFrontStandardAboutPanel(_:)))
        app.addItem(.separator())
        command(app, "检查更新…", "checkUpdates", "")
        command(app, "退出登录…", "logout", "")
        command(app, "设置…", "settings", ",")
        app.addItem(.separator())
        let services = NSMenu(title: "服务")
        app.addItem(withTitle: "服务", action: nil, keyEquivalent: "").submenu = services
        NSApp.servicesMenu = services
        app.addItem(.separator())
        add(app, "隐藏 MyChat", #selector(NSApplication.hide(_:)), "h")
        add(app, "隐藏其他", #selector(NSApplication.hideOtherApplications(_:)), "h", [.command, .option])
        add(app, "全部显示", #selector(NSApplication.unhideAllApplications(_:)))
        app.addItem(.separator())
        add(app, "退出 MyChat", #selector(NSApplication.terminate(_:)), "q")

        let chat = menu("聊天")
        command(chat, "添加好友…", "addFriend", "d")
        command(chat, "截图…", "capture", "j")
        command(chat, "发起聊天…", "new", "n")
        add(chat, "在独立窗口打开", #selector(runCommand(_:)), "o", [.command, .option],
            target: self).representedObject = "openChatWindow"
        command(chat, "搜索", "search", "f")
        chat.addItem(.separator())
        add(chat, "关闭窗口", #selector(NSWindow.performClose(_:)), "w")

        let edit = menu("编辑")
        add(edit, "撤销", Selector(("undo:")), "z")
        add(edit, "重做", Selector(("redo:")), "z", [.command, .shift])
        edit.addItem(.separator())
        add(edit, "剪切", #selector(NSText.cut(_:)), "x")
        add(edit, "复制", #selector(NSText.copy(_:)), "c")
        add(edit, "粘贴", #selector(NSText.paste(_:)), "v")
        add(edit, "全选", #selector(NSText.selectAll(_:)), "a")
        edit.addItem(.separator())
        add(edit, "表情与符号", #selector(NSApplication.orderFrontCharacterPalette(_:)), " ", [.control, .command])

        let view = menu("显示")
        command(view, "放大", "zoomIn", "=")
        command(view, "缩小", "zoomOut", "-")
        command(view, "实际大小", "resetZoom", "0")
        view.addItem(.separator())
        add(view, "进入全屏幕", #selector(NSWindow.toggleFullScreen(_:)), "f", [.command, .control])

        let windows = menu("窗口")
        add(windows, "最小化", #selector(NSWindow.performMiniaturize(_:)), "m")
        add(windows, "缩放", #selector(NSWindow.performZoom(_:)))
        windows.addItem(.separator())
        add(windows, "显示 MyChat", #selector(showWindow), "1", target: self)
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
