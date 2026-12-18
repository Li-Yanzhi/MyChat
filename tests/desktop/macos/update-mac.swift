import AppKit

// Exercise the release verifier and atomic replacement in a disposable folder.
@MainActor final class Desktop {
    let home=URL(string:"https://example.invalid")!
    let web=(url:URL?.none,unused:false)
    let window=(isKeyWindow:false,unused:false)
    func owned(_ url:URL?) -> Bool { false }
    func dispatch(_ name:String,_ payload:Any) {}
}
@main enum UpdateTest {
    static func main() throws {
        let fm=FileManager.default
        let dist=URL(fileURLWithPath:"dist")
        let root=fm.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        try fm.createDirectory(at:root,withIntermediateDirectories:false)
        defer { try? fm.removeItem(at:root) }
        let target=root.appendingPathComponent("MyChat.app")
        let version=Bundle(url:dist.appendingPathComponent("MyChat.app"))!.object(forInfoDictionaryKey:"CFBundleShortVersionString") as! String
        let key=try Data(contentsOf:dist.appendingPathComponent("MyChat.app/Contents/Resources/update.der"))
        let sig=try Data(contentsOf:dist.appendingPathComponent(MacRelease.file+".sig"))
        let bytes=try Data(contentsOf:dist.appendingPathComponent(MacRelease.file))
        try MacRelease.validate(bytes,signature:sig,version:version,key:key)
        for (zip,v) in [(bytes+"x".data(using:.utf8)!,version),(bytes,version+".1")] {
            do { try MacRelease.validate(zip,signature:sig,version:v,key:key); fatalError("bad signature accepted") }
            catch { }
        }
        try fm.createDirectory(at:target,withIntermediateDirectories:false)
        let staged=try MacRelease.stage(bytes,version:version,target:target)
        try MacRelease.swap(target,staged)
        try MacRelease.run("/usr/bin/codesign",["--verify","--deep","--strict",target.path])
        try MacRelease.swap(target,staged)
        precondition(tryEmpty(target))
        print("PASS signed release, tamper and version rejection, atomic swap and rollback")
    }
    static func tryEmpty(_ folder:URL)->Bool {
        (try? FileManager.default.contentsOfDirectory(atPath:folder.path).isEmpty)==true
    }
}
