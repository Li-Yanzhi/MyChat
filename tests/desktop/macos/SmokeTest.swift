#if SMOKE_TEST
import AppKit
import WebKit

// Nonpersistent production-origin login check. No hardware, personal data or credentials.
@MainActor
final class SmokeTest {
    private var running = false
    func run(_ host: Desktop) {
        guard !running, host.owned(host.web.url) else { return }
        running=true
        for language in ["en", "zh-Hans"] {
            guard let path = Bundle.main.path(forResource: language, ofType: "lproj"),
                  let bundle = Bundle(path: path),
                  bundle.localizedString(forKey: "menu.chat", value: nil, table: nil) == (language == "en" ? "Chat" : "聊天"),
                  bundle.localizedString(forKey: "NSCameraUsageDescription", value: nil, table: "InfoPlist") != "NSCameraUsageDescription"
            else { return host.finishTest(false, "FAIL missing native localization: \(language)") }
        }
        Task { @MainActor in
            do {
                let ready = """
                for(let i=0;i<100&&!document.querySelector('#signup');i++)
                    await new Promise(resolve=>setTimeout(resolve,100));
                if(!document.querySelector('#signup')||!document.querySelector('#app').hidden)return 'FAIL login gate';
                if(platform!=='macOS'||!native||!supportsCalls())return 'FAIL Mac integration';
                const versions=await api('version');
                if(appVersion!==versions.macOS||pageVersion!==versions.server)return 'FAIL release versions';
                if((await fetch('/api/state')).status!==401)return 'FAIL anonymous state';
                document.querySelector('#signup').click();
                if(document.querySelector('#nameLabel').hidden)return 'FAIL registration';
                const pgp=await library();
                const keys=await pgp.generateKey({type:'ecc',curve:'curve25519Legacy',userIDs:[{name:'MyChat'}],format:'object'});
                const box=await pgp.encrypt({message:await pgp.createMessage({text:'smoke'}),encryptionKeys:keys.publicKey,signingKeys:keys.privateKey});
                const opened=await pgp.decrypt({message:await pgp.readMessage({armoredMessage:box}),decryptionKeys:keys.privateKey,verificationKeys:keys.publicKey,expectSigned:true});
                if(opened.data!=='smoke')return 'FAIL signed messages';
                await loadQR();
                const link=location.origin+'/#friend=smoketest';
                const matrix=mychatMatrix(link),side=Math.sqrt(matrix.length)*5;
                const pixels=new Uint8Array(side*side*4);
                for(let i=0;i<side*side;i++){
                    const cell=Math.floor(i/side/5)*side/5+Math.floor((i%side)/5);
                    pixels.fill(matrix[cell]?0:255,4*i,4*i+3);pixels[4*i+3]=255;
                }
                if(mychatReadQR(side,side,pixels)!==link)return 'FAIL QR roundtrip';
                await checkUpdates();
                if(document.querySelector('#updatePrompt'))return 'FAIL unexpected update';
                const id=crypto.randomUUID();
                const response=new Promise(resolve=>{
                    window.addEventListener('mychat-capture',e=>resolve(e.detail.id===id&&!e.detail.dataURL),{once:true});
                    setTimeout(()=>resolve(false),2500);
                });
                host('capture',{id});
                if(!await response)return 'FAIL screenshot cancellation bridge';
                return 'PASS OpenPGP, QR codec, login required, registration, installed version, media support and capture bridge';
                """
                let web=host.web!
                let result=try await web.callAsyncJavaScript(ready,in:nil,contentWorld:.page) as? String ?? "FAIL login"
                guard result.hasPrefix("PASS") else {return host.finishTest(false,result)}
                print(result)
                let script=try String(contentsOfFile:"tests/desktop/macos/wk-relay.js",encoding:.utf8)
                let relay=try await web.callAsyncJavaScript(script,in:nil,contentWorld:.page) as? String ?? "FAIL relay"
                host.finishTest(relay.hasPrefix("PASS"),relay)
            } catch {
                host.finishTest(false,(error as NSError).userInfo["WKJavaScriptExceptionMessage"] as? String ?? error.localizedDescription)
            }
        }
    }
}
#endif
