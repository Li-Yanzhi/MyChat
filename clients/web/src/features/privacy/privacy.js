'use strict';
shapes.lock='<rect x="4" y="10" width="16" height="12" rx="3"/><path d="M7 10V7a5 5 0 0 1 10 0v3m-5 5v2"/>';
let cryptoLoader,unlocked;
const vaultKey=()=> 'mychat.identity.'+db.me;
const security=()=>api('security',{});
async function library(){
  if(!cryptoLoader)cryptoLoader=new Promise((ok,fail)=>{
    const s=document.createElement('script');s.src='/openpgp.min.js';
    s.onload=()=>ok(window.openpgp);s.onerror=()=>{cryptoLoader=null;fail(new Error(tr('无法加载加密组件')))};document.head.append(s);
  });
  return cryptoLoader;
}
const field=(id,label,type='password')=>`<label class="formLabel" for="${id}">${e(label)}</label><div class="field"><input id="${id}" type="${type}" autocomplete="off"></div>`;
const authFields=otp=>field('confirmPass',tr('当前账号密码'))+(otp?field('otp',tr('动态验证码'),'text'):'');
const credentials=()=>({actor:db.me,password:$('#confirmPass').value,code:$('#otp')?.value.trim()});
const pushSupported=()=>!platform&&'serviceWorker' in navigator&&'PushManager' in window&&'Notification' in window;
actionMap.securityCenter=async()=>{
  const s=await security();
  const push=pushSupported()?await api('pushConfig',{}):null;
  modal(tr('安全、加密与备份'),line('accountSecurity',tr('账号安全'))+
    line('otpChange',s.otp?tr('停用两步验证'):tr('开启两步验证'))+
    line('codes',tr('生成新恢复码'),e(tr('剩余 {0} 个',s.codes)))+
    (push?line('webNotify',push.enabled?tr('关闭浏览器推送'):tr('开启浏览器推送')):'')+
    line('identity',tr('加密身份'),unlocked?tr('已解锁'):s.keys[db.me]?tr('已创建'):tr('未创建'))+
    (unlocked?line('lockIdentity',tr('锁定私钥')):'')+
    line('backup',tr('导出加密备份'))+line('restore',tr('恢复备份与授权本机'))+
    `<p class="description">${tr('恢复码可重设账号密码。加密身份使用单独的密钥口令，换设备前请先导出备份。')}</p>`);
};
const notificationWorker='/notify-worker.js?lang='+MyChatI18n.locale;
if(navigator.serviceWorker){
  navigator.serviceWorker.getRegistration().then(reg=>{
    const worker=reg?.installing||reg?.waiting||reg?.active;
    if(worker&&new URL(worker.scriptURL).pathname==='/notify-worker.js'&&worker.scriptURL!==location.origin+notificationWorker)
      return navigator.serviceWorker.register(notificationWorker);
  }).catch(fail);
}
actionMap.webNotify=async()=>{
  const granted=await Notification.requestPermission();
  const config=await api('pushConfig',{}),reg=await navigator.serviceWorker.register(notificationWorker);
  await navigator.serviceWorker.ready;
  let sub=await reg.pushManager.getSubscription();
  if(config.enabled){
    await api('unsubscribe',{});await sub?.unsubscribe();
  }else{
    if(granted!=='granted')throw new Error(tr('请先允许浏览器通知'));
    if(!sub)sub=await reg.pushManager.subscribe({applicationServerKey:config.public,userVisibleOnly:true});
    await api('subscribe',{subscription:sub.toJSON()});
  }
  await actionMap.securityCenter();
};
function showCodes(codes){
  modal(tr('请离线保存恢复码'),`<p class="description">${tr('每个码仅可用一次。可用于重设密码或替代一次动态验证码。旧恢复码已失效。')}</p><pre class="codes">${codes.map(e).join('\n')}</pre>`,tr('已保存'),()=>true);
}
actionMap.codes=async()=>{
  const s=await security();
  modal(tr('更换恢复码'),authFields(s.otp),tr('生成'),async()=>{
    const r=await api('recoveryCodes',credentials());return ()=>showCodes(r.codes);
  });
};
actionMap.otpChange=async()=>{
  const s=await security();
  modal(s.otp?tr('停用两步验证'):tr('开启两步验证'),authFields(s.otp),tr('继续'),async()=>{
    const args=credentials(),r=await api(s.otp?'disableOTP':'securitySetup',args);
    if(s.otp)return ()=>toast(tr('已停用'));
    return async()=>{
      modal(tr('绑定验证器'),`<p class="description">${tr('用验证器扫码，或输入下方密钥。10 分钟内完成绑定。')}</p><div class="codeSheet"><canvas id="otpCanvas" aria-label="${e(tr('验证器二维码'))}"></canvas><code>${e(r.secret)}</code></div>`+field('otp',tr('六位动态验证码'),'text'),tr('确认'),async()=>{
        const result=await api('setOTP',{...args,code:$('#otp').value.trim()});return ()=>showCodes(result.codes);
      });
      await loadQR();const canvas=$('#otpCanvas');if(!canvas)return;
      const bits=mychatMatrix(r.url),n=Math.sqrt(bits.length);canvas.width=canvas.height=n*5;
      const ctx=canvas.getContext('2d');ctx.fillStyle='white';ctx.fillRect(0,0,n*5,n*5);ctx.fillStyle='black';
      bits.forEach((v,i)=>{if(v)ctx.fillRect(i%n*5,Math.floor(i/n)*5,5,5)});
    };
  });
};
actionMap.lockIdentity=()=>{unlocked=null;closeModal();toast(tr('已锁定'))};
const passField=()=>field('keyPass',tr('独立密钥口令（至少 12 个字符）'));
async function openKey(armoredKey,passphrase,expected){
  const pgp=await library(),privateKey=await pgp.readPrivateKey({armoredKey});
  if(!expected||privateKey.toPublic().armor()!==expected)throw new Error(tr('私钥与账号身份不匹配'));
  return pgp.decryptKey({privateKey,passphrase});
}
async function identity(after){
  const s=await security(),existing=s.keys[db.me];
  let stored=localStorage.getItem(vaultKey());
  if(!stored&&existing&&localStorage.getItem(vaultKey()+'.pending')){
    const key=await (await library()).readPrivateKey({armoredKey:localStorage.getItem(vaultKey()+'.pending')});
    if(key.toPublic().armor()===existing){
      stored=localStorage.getItem(vaultKey()+'.pending');localStorage.setItem(vaultKey(),stored);
      localStorage.removeItem(vaultKey()+'.pending');
    }
  }
  if(unlocked&&existing===unlocked.toPublic().armor()){
    if(after)return after();
    return modal(tr('我的加密身份'),`<p>${tr('请通过其他可信渠道向好友核对指纹。')}</p><code class="finger">${e(unlocked.getFingerprint())}</code>`+line('backup',tr('备份或迁移身份'))+line('lockIdentity',tr('锁定私钥')));
  }
  if(existing&&!stored)return modal(tr('需要授权本机'),`<p class="description">${tr('请在已有设备上导出加密备份，然后在这里导入并输入独立口令。')}</p>`+line('restore',tr('导入备份')));
  modal(existing?tr('解锁我的私钥'):tr('创建加密身份'),
    `<p class="description">${tr('私钥加密保存在本机。清理站点数据前请备份，丢失私钥或口令将无法恢复密文。')}</p>`+
    (!existing?authFields(s.otp):'')+passField(),existing?tr('解锁'):tr('创建'),async()=>{
      const passphrase=$('#keyPass').value;
      if(passphrase.length<12)throw new Error(tr('密钥口令至少 12 个字符'));
      const pgp=await library();
      if(existing)unlocked=await openKey(stored,passphrase,existing);
      else{
        const auth=credentials();
        if(auth.password===passphrase)throw new Error(tr('请使用独立密钥口令'));
        const keys=await pgp.generateKey({type:'ecc',curve:'curve25519Legacy',userIDs:[{name:'MyChat'}],passphrase});
        const key=await openKey(keys.privateKey,passphrase,keys.publicKey);
        localStorage.setItem(vaultKey()+'.pending',keys.privateKey);
        await api('registerKey',{...auth,text:keys.publicKey});
        localStorage.setItem(vaultKey(),keys.privateKey);localStorage.removeItem(vaultKey()+'.pending');unlocked=key;
      }
      return after||(()=>actionMap.identity());
    });
}
actionMap.identity=()=>identity();
async function recipientKeys(c){
  const s=await security(),pgp=await library();
  return Promise.all(c.members.map(async id=>{
    if(!s.keys[id])throw new Error(tr('{0} 尚未创建加密身份',display(id)));
    const key=await pgp.readKey({armoredKey:s.keys[id]});
    const pin=localStorage.getItem('mychat.pin.'+db.me+'.'+id);
    if(pin&&pin!==key.getFingerprint())throw new Error(tr('成员指纹变化，已停止发送'));
    return key;
  }));
}
actionMap.secureCompose=()=>identity(async()=>{
  const c=current(),keys=await recipientKeys(c);
  modal(tr('加密发送'),`<p class="description">${tr('仅本次正文和附件加密。普通输入框仍发送普通消息。首次发送请在其他渠道核对指纹。')}</p>
    <details><summary>${tr('{0} 位收件成员 · 查看指纹',keys.length)}</summary>${keys.map((k,i)=>`<p>${e(display(c.members[i]))}</p><code class="finger">${k.getFingerprint()}</code>`).join('')}</details>
    <textarea class="noticeText" id="secretText" maxlength="16000" placeholder="${e(tr('仅收件成员可解密'))}"></textarea>
    <input type="file" id="secretFile" aria-label="${e(tr('选择加密附件'))}">`,tr('加密并发送'),async()=>{
      const file=$('#secretFile').files[0],text=$('#secretText').value;
      if(!text.trim()&&!file)throw new Error(tr('请输入消息或选择附件'));
      if(file?.size>9*1024*1024)throw new Error(tr('加密附件请控制在 9 MB 内'));
      const id=crypto.randomUUID(),pgp=await library();
      keys.forEach((k,i)=>localStorage.setItem('mychat.pin.'+db.me+'.'+c.members[i],k.getFingerprint()));
      const meta={id,chat:c.id,from:db.me,text,name:file?.name,type:file?.type};
      const data=new Blob([JSON.stringify(meta)+'\n',file||'']);
      const binary=await pgp.encrypt({message:await pgp.createMessage({binary:new Uint8Array(await data.arrayBuffer())}),encryptionKeys:keys,signingKeys:unlocked,format:'binary'});
      const armored=pgp.armor(pgp.enums.armor.message,binary);
      const useFile=file||armored.length>15500;
      await enqueue(c.id,{kind:'sealed',audience:c.members,text:useFile?'':armored},useFile?new File([binary],'message.pgp'):null,id);
    });
});
actionMap.openSealed=id=>identity(async()=>{
  const c=current(),m=c.messages.find(x=>x.id===id);
  if(!m||m.revoked)throw new Error(tr('消息已不可用'));
  const pgp=await library(),s=await api('security',{chat:c.id,id:m.id});
  if(!s.keys[m.from])throw new Error(tr('无法验证发件人身份'));
  const key=await pgp.readKey({armoredKey:s.keys[m.from]});
  const pin=localStorage.getItem('mychat.pin.'+db.me+'.'+m.from);
  if(pin&&pin!==key.getFingerprint())throw new Error(tr('发件人指纹变化'));
  const message=m.file?await pgp.readMessage({binaryMessage:new Uint8Array(await (await fetch('/api/file/'+m.file)).arrayBuffer())}):await pgp.readMessage({armoredMessage:m.text});
  const result=await pgp.decrypt({message,decryptionKeys:unlocked,verificationKeys:key,expectSigned:true,format:'binary'});
  await result.signatures[0].verified;
  if(result.data.length>11*1024*1024)throw new Error(tr('解密内容过大'));
  const n=result.data.indexOf(10),meta=JSON.parse(new TextDecoder().decode(result.data.slice(0,n)));
  const digest=await crypto.subtle.digest('SHA-256',new TextEncoder().encode('send/'+m.from+'/'+c.id+'/'+meta.id));
  if(meta.chat!==c.id||meta.from!==m.from||'m_'+btoa(String.fromCharCode(...new Uint8Array(digest))).replaceAll('+','-').replaceAll('/','_').replaceAll('=','')!==m.id)throw new Error(tr('签名上下文不匹配'));
  modal(tr('加密消息 · {0}',display(m.from)),`<p class="noticeRead">${e(meta.text)}</p>${meta.name?`<button class="secondary" id="saveSecret">${e(tr('下载 {0}',meta.name))}</button>`:''}<p class="description">${tr('签名已验证 · 发件人指纹')}</p><code class="finger">${key.getFingerprint()}</code>`);
  if(meta.name)$('#saveSecret').onclick=()=>downloadURL(URL.createObjectURL(new Blob([result.data.slice(n+1)],{type:'application/octet-stream'})),meta.name,true);
});


const backupField=()=>field('backupPass',tr('独立备份口令（至少 16 个字符）'));
actionMap.backup=async()=>{
  const {otp}=await security();
  modal(tr('导出加密备份'),`<p class="description">${tr('包含可见的聊天记录和本机加密私钥。私钥仍需原密钥口令。请将备份和口令分开保存。')}</p>
  <label class="checkRow"><input type="checkbox" id="backupFiles">${tr('包括附件（最多 100 MB）')}</label>${authFields(otp)}${backupField()}`,tr('导出'),async()=>{
    const pass=$('#backupPass').value;
    if(pass.length<16)throw new Error(tr('请使用至少 16 个字符的备份口令'));
    await api('reauthenticate',credentials());
    const pgp=await library();
    const bundle={v:1,owner:db.me,origin:location.origin,identity:localStorage.getItem(vaultKey()),chats:db.chats.map(c=>({id:c.id,name:chatName(c),messages:c.messages.filter(m=>!disappearing(m))})),files:[]};
    const chunks=[];let size=0;
    if($('#backupFiles').checked){
      const ids=new Set(bundle.chats.flatMap(c=>c.messages.flatMap(m=>(m.bundle||[m]).map(item=>item.file)).filter(Boolean)));
      for(const id of ids){
        const res=await fetch('/api/file/'+encodeURIComponent(id));
        if(!res.ok)throw new Error(tr('存在无法读取的附件，请检查权限或取消包含附件'));
        const blob=await res.blob();size+=blob.size;
        if(size>100*1024*1024)throw new Error(tr('附件过多，请先导出消息'));
        bundle.files.push({id,size:blob.size});chunks.push(blob);
      }
    }
    const binary=new Uint8Array(await new Blob([JSON.stringify(bundle)+'\n',...chunks]).arrayBuffer());
    const cipher=await pgp.encrypt({message:await pgp.createMessage({binary}),passwords:[pass],format:'binary'});
    downloadURL(URL.createObjectURL(new Blob([cipher],{type:'application/octet-stream'})),'MyChat-'+Date.now()+'.pgp',true);
  });
};
actionMap.restore=async()=>{
  const {otp}=await security();
  modal(tr('恢复备份与授权本机'),`<input type="file" id="backupInput" accept=".pgp" aria-label="${e(tr('选择加密备份'))}">${authFields(otp)}${backupField()}<p class="description">${tr('核对账号后在本机打开历史记录，保留当前云端消息。若包含私钥，会恢复到此设备，解锁仍需原密钥口令。')}</p>`,tr('打开备份'),async()=>{
    const file=$('#backupInput').files[0];if(!file||file.size>160*1024*1024)throw new Error(tr('请选择有效备份'));
    await api('reauthenticate',credentials());
    const pgp=await library();
    const {data}=await pgp.decrypt({message:await pgp.readMessage({binaryMessage:new Uint8Array(await file.arrayBuffer())}),passwords:[$('#backupPass').value],format:'binary'});
    const n=data.indexOf(10),b=JSON.parse(new TextDecoder().decode(data.slice(0,n)));
    if(b.v!==1||b.origin!==location.origin||b.owner!==db.me)throw new Error(tr('此备份属于其他账号或站点'));
    if(b.identity){
      const priv=await pgp.readPrivateKey({armoredKey:b.identity});
      if(priv.isDecrypted()||priv.toPublic().armor()!==(await security()).keys[db.me])throw new Error(tr('加密身份不一致'));
      if(!localStorage.getItem(vaultKey()))localStorage.setItem(vaultKey(),b.identity);
    }
    return ()=>{
      const files=new Map();let offset=n+1;
      for(const f of b.files){files.set(f.id,data.subarray(offset,offset+f.size));offset+=f.size}
      const row=(m,author)=>`<p>${e(time(m.at))} · ${e(author)}　${e(preview(m))} ${files.has(m.file)?`<button class="link" data-export="${e(m.file)}" data-name="${e(m.name||'message.pgp')}">${tr('保存附件')}</button>`:''}</p>`;
      modal(tr('备份记录 · {0} 个会话',b.chats.length),b.chats.map(c=>`<details><summary>${e(c.name)} · ${c.messages.length}</summary>${c.messages.map(m=>row(m,display(m.from))+(m.bundle||[]).map(item=>row(item,item.from)).join('')).join('')}</details>`).join(''));
      for(const el of all('[data-export]'))el.onclick=()=>downloadURL(URL.createObjectURL(new Blob([files.get(el.dataset.export)])),el.dataset.name,true);
    };
  });
};
