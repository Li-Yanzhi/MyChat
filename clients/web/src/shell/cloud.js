'use strict';
const isFriend=id=>db.chats.some(c=>!isGroup(c)&&c.members.length===2&&c.members.includes(id));
function friendRequests(){
  return (db.requests||[]).map(u=>`<div class="request"><b>${e(u.name)} <small>@${e(u.handle)}</small></b>想加你为好友${u.verification?`<p class="verifyNote">${e(u.verification)}</p>`:""}<div><button data-do="accept" data-id="${e(u.id)}">接受</button><button data-do="decline" data-id="${e(u.id)}">忽略</button></div></div>`).join('');
}
function addFriend(){
  modal('添加好友',`<p class="handle">我的账号　@${e(user(db.me).handle)}</p><div class="field"><input placeholder="输入对方的 MyChat 账号" id="friendID" autocomplete="off" maxlength="25"></div><label class="formLabel">验证消息</label><div class="field"><input id="verification" maxlength="120" placeholder="告诉对方你是谁"></div>`,'发送请求',async()=>{
    await api('friend',{id:$('#friendID').value.trim().replace(/^@/,''),text:$('#verification').value.trim()});toast('已发送好友请求');
  });
}
async function answerFriend(id,enabled){
  const r=await api('answerFriend',{id,enabled});await refresh();if(r.id)openChat(r.id);
}
function downloads(){
  return `<div class="downloadList">
    <a href="/downloads/MyChat-Setup-x64.exe" download><svg width="21" height="21" viewBox="0 0 20 20" fill="currentColor"><path d="M1 1h8.4v8.4H1zm9.6 0H19v8.4h-8.4zM1 10.6h8.4V19H1zm9.6 0H19V19h-8.4z"/></svg><span>Windows<small>10 / 11 · x64</small></span>${icon('download',17)}</a>
    <a href="/downloads/MyChat-macOS-arm64.dmg" download>${icon('transfer',24)}<span>macOS<small>Apple 芯片 · 13+</small></span>${icon('download',17)}</a>
    </div><div class="alternates"><a href="/downloads/MyChat-Windows-x64.zip" download>Windows 便携版</a> · <a href="/downloads/MyChat-macOS-arm64.zip" download>Mac ZIP</a> · <a href="/downloads/SHA256SUMS" download>校验值</a></div>`;
}
Object.assign(actionMap,{
  addFriend,
  accept:id=>answerFriend(id,true),decline:id=>answerFriend(id,false),
  downloads:()=>modal('下载 MyChat',downloads()),
  logout:()=>ask('退出登录','这台设备将退出当前的云端账号。','退出',async()=>{
    clearTimeout(saveTimer);await save(0);await api('logout',{});location.replace('/');
  })
});
function cloudLogin(){
  const box=$('#start');
  box.className='welcome';
  box.innerHTML=`<section class="entry">
    <div class="scenery"><div class="brand"><span>${icon('chat',31)}</span>MyChat</div>
    <h1>把今天，<br>分享给朋友。</h1>
    <div class="helloMsg"><img src="/art/a2.svg" alt=""><span>周末一起去看海吗？</span></div>
    <div class="helloMsg replyMsg"><span>好呀，四点见！☀️</span><img src="/art/a1.svg" alt=""></div></div>
    <section class="loginPane"><div class="loginInside">
      <div class="authModes"><button id="signin">登录</button><button id="signup">注册</button></div>
      <form id="accountForm">
        <label>MyChat 账号<input id="handle" name="username" maxlength="24" required autocapitalize="none" autocomplete="username" spellcheck="false" placeholder="请输入账号"></label>
        <label id="nameLabel" hidden>昵称<input id="displayName" maxlength="40" autocomplete="nickname" placeholder="选填，默认使用账号"></label>
        <label>密码<input id="password" name="password" required type="password" autocomplete="current-password" minlength="10" maxlength="96" placeholder="请输入密码"></label>
        <label id="factorLabel" hidden>动态验证码或恢复码<input id="factor" autocomplete="one-time-code" maxlength="48"></label>
        <div id="authError" role="alert"></div><button class="authSubmit" type="submit">登录网页版</button>
      </form>
      <button class="link" id="resetAccount">使用恢复码重设密码</button>
      <p class="securityNote">普通消息保存在云端。敏感内容请使用加密发送。</p>
      ${platform||document.body.dataset.webOnly?'':`<div class="downloadTitle">下载桌面客户端</div>${downloads()}`}
    </div></section></section>`;
  let register=false,reset=false;
  $('#resetAccount').onclick=()=>{
    mode(false);reset=true;$('#factorLabel').hidden=false;
    $('#password').placeholder='请输入新密码';$('#password').autocomplete='new-password';
    $('.authSubmit').textContent='重设密码并退出所有旧设备';
    $('#authError').textContent='填写账号、新密码和一次性恢复码。重设将停用旧的两步验证和恢复码。';
  };
  function mode(create){
    register=create;reset=false;$('#factorLabel').hidden=true;
    $('#signin').classList.toggle('chosen',!create);$('#signup').classList.toggle('chosen',create);
    $('#nameLabel').hidden=!create;
    $('#handle').placeholder=create?'3–24 位，字母开头，可用数字和下划线':'请输入账号';
    $('#password').placeholder=create?'请输入至少 10 位密码':'请输入密码';
    $('#password').autocomplete=create?'new-password':'current-password';
    $('.authSubmit').textContent=create?'注册并登录':'登录';
    $('#authError').textContent='';
  }
  $('#signin').onclick=()=>mode(false);$('#signup').onclick=()=>mode(true);
  mode(location.search.includes('register'));
  $('#accountForm').onsubmit=async ev=>{
    ev.preventDefault();
    const button=$('.authSubmit');if(button.disabled)return;
    button.disabled=true;$('#authError').textContent='';
    try{
      await api(reset?'reset':register?'register':'login',{code:$('#factor').value.trim(),recovery:$('#factor').value.trim(),handle:$('#handle').value,password:$('#password').value,name:register?$('#displayName').value:''});
      $('#password').value='';
      const state=await api('state');setup(state);box.replaceChildren();
    }catch(err){if(err.status===401)$('#factorLabel').hidden=false;$('#authError').textContent=err.message||'连接失败，请重试'}
    finally{button.disabled=false}
  };
}
