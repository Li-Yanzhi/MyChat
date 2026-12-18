import AppKit
import Security

enum MacRelease {
    static let file = "MyChat-macOS-arm64.zip"
    static let invalid = CocoaError(.fileReadCorruptFile)
    static func validate(_ bytes: Data, signature: Data, version: String, key: Data) throws {
        let attrs = [kSecAttrKeyType: kSecAttrKeyTypeRSA, kSecAttrKeyClass: kSecAttrKeyClassPublic] as CFDictionary
        let payload = Data((version+"\n"+file+"\n").utf8) + bytes
        guard let pub = SecKeyCreateWithData(key as CFData,attrs,nil),
              SecKeyVerifySignature(pub,.rsaSignatureMessagePKCS1v15SHA256,payload as CFData,signature as CFData,nil)
        else { throw invalid }
    }

    static func run(_ path:String, _ args:[String]) throws {
        let tool=Process()
        tool.executableURL=URL(fileURLWithPath:path)
        tool.arguments=args
        try tool.run()
        tool.waitUntilExit()
        if tool.terminationStatus != 0 { throw invalid }
    }

    static func stage(_ bytes:Data, version:String, target:URL) throws -> URL {
        let fm=FileManager.default
        let folder=target.deletingLastPathComponent().appendingPathComponent(".mychat-"+UUID().uuidString)
        try fm.createDirectory(at:folder,withIntermediateDirectories:false,attributes:[.posixPermissions:0o700])
        do {
            let zip=folder.appendingPathComponent(file)
            try bytes.write(to:zip)
            try run("/usr/bin/ditto",["-x","-k",zip.path,folder.path])
            let app=folder.appendingPathComponent("MyChat.app")
            try run("/usr/bin/codesign",["--verify","--deep","--strict",app.path])
            guard let bundle=Bundle(url:app), bundle.bundleIdentifier=="local.mychat.desktop",
                bundle.object(forInfoDictionaryKey:"CFBundleShortVersionString") as? String == version else { throw invalid }
            return app
        } catch {
            try? fm.removeItem(at:folder)
            throw error
        }
    }

    static func swap(_ a:URL, _ b:URL) throws {
        guard renamex_np(a.path,b.path,UInt32(RENAME_SWAP)) == 0 else { throw CocoaError(.fileWriteNoPermission) }
    }
}

@MainActor
final class MacUpdater {
    private var ready: (version:String, bytes:Data)?
    private var busy=false

    func request(_ version:String, install:Bool, from desktop:Desktop) {
        guard !busy,version.range(of:"^[0-9]{1,5}\\.[0-9]{1,5}\\.[0-9]{1,5}$",options:.regularExpression) != nil,
            let current=Bundle.main.object(forInfoDictionaryKey:"CFBundleShortVersionString") as? String,
            version.compare(current,options:.numeric) == .orderedDescending else { return }
        busy=true
        Task {
            defer { busy=false }
            @MainActor func report(_ state:String) {
                if desktop.owned(desktop.web.url) {
                    desktop.dispatch("mychat-update",["state":state,"version":version])
                }
            }
            do {
                if !install {
                    if ready?.version != version {
                        let base=desktop.home.appendingPathComponent("downloads")
                        func fetch(_ name:String) async throws -> Data {
                            let url=base.appendingPathComponent(name)
                            let req=URLRequest(url:url,cachePolicy:.reloadIgnoringLocalCacheData,timeoutInterval:60)
                            let (bytes,response)=try await URLSession.shared.data(for:req)
                            guard response.url==url,(response as? HTTPURLResponse)?.statusCode==200,
                                  bytes.count<=64*1024*1024 else { throw MacRelease.invalid }
                            return bytes
                        }
                        let sig=try await fetch(MacRelease.file+".sig")
                        let zip=try await fetch(MacRelease.file)
                        guard let key=Bundle.main.url(forResource:"update",withExtension:"der") else { throw MacRelease.invalid }
                        try MacRelease.validate(zip,signature:sig,version:version,key:Data(contentsOf:key))
                        ready=(version,zip)
                    }
                    report("ready")
                    return
                }
                guard let update=ready,update.version==version,desktop.window.isKeyWindow else { throw MacRelease.invalid }
                let target=Bundle.main.bundleURL
                let app=try await Task.detached { try MacRelease.stage(update.bytes,version:version,target:target) }.value
                let folder=app.deletingLastPathComponent()
                do { try MacRelease.swap(target,app) }
                catch { try? FileManager.default.removeItem(at:folder); throw error }
                do {
                    let helper=Process()
                    helper.executableURL=target.appendingPathComponent("Contents/MacOS/MyChat")
                    helper.arguments=["--finish-update",String(getpid())]
                    try helper.run()
                } catch {
                    try MacRelease.swap(target,app)
                    try? FileManager.default.removeItem(at:folder)
                    throw error
                }
                try? FileManager.default.removeItem(at:folder)
                NSApp.terminate(nil)
            } catch { report(install ? "installError":"failed") }
        }
    }
}
