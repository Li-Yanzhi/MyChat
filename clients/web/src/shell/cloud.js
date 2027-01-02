'use strict';
MyChatI18n.beforeChange=async()=>{
  if(!db)return true;
  if(activeCall||conference||recorder?.state==='recording'||sending||capturing){
    toast(tr('请先完成当前操作，再切换语言'));
    return false;
  }
  await save(0);
  if(!same(p.draft,prefsBase.draft)){
    toast(tr('草稿尚未保存，请稍后再切换语言'));
    return false;
  }
  return true;
};
const isFriend=id=>db.chats.some(c=>!isGroup(c)&&c.members.length===2&&c.members.includes(id));
function friendRequests(){
  return (db.requests||[]).map(u=>`<div class="request"><b>${e(u.name)} <small>@${e(u.handle)}</small></b>${tr('想加你为好友')}${u.verification?`<p class="verifyNote">${e(u.verification)}</p>`:""}<div><button data-do="accept" data-id="${e(u.id)}">${tr('接受')}</button><button data-do="decline" data-id="${e(u.id)}">${tr('忽略')}</button></div></div>`).join('');
}
function addFriend(){
  modal(tr('添加好友'),`<p class="handle">${tr('我的账号　@')}${e(user(db.me).handle)}</p><div class="field"><input placeholder="${tr('输入对方的 MyChat 账号')}" id="friendID" autocomplete="off" maxlength="25"></div><label class="formLabel">${tr('验证消息')}</label><div class="field"><input id="verification" maxlength="120" placeholder="${tr('告诉对方你是谁')}"></div>`,tr('发送请求'),async()=>{
    await api('friend',{id:$('#friendID').value.trim().replace(/^@/,''),text:$('#verification').value.trim()});toast(tr('已发送好友请求'));
  });
}
async function answerFriend(id,enabled){
  const r=await api('answerFriend',{id,enabled});await refresh();if(r.id)openChat(r.id);
}
Object.assign(actionMap,{
  addFriend,
  accept:id=>answerFriend(id,true),decline:id=>answerFriend(id,false),
  downloads:()=>modal(tr('下载 MyChat'),downloads()),
  logout:()=>ask(tr('退出登录'),tr('这台设备将退出当前的云端账号。'),tr('退出'),async()=>{
    clearTimeout(saveTimer);await save(0);await api('logout',{});returnToLogin();
  })
});
let sitePolicy={registrationEnabled:true},sitePending=false;
function showSitePolicy(){
  const {maintenance,announcement,registrationEnabled,inviteRequired}=sitePolicy;
  const notice=[maintenance?tr('服务器维护中，暂时仅限管理员使用。'):'',announcement?tr('系统公告 · ')+announcement:''].filter(Boolean).join('\n');
  document.body.classList.toggle('siteMaintenance',!!maintenance);
  for(const panel of all('.siteNotice')){
    if(panel.textContent!==notice)panel.textContent=notice;
    panel.hidden=!notice;
  }
  const signup=$('#signup');
  if(!signup)return;
  $('#emailRecovery').hidden=!sitePolicy.emailRecovery;
  signup.disabled=maintenance||!registrationEnabled;
  signup.textContent=signup.disabled?tr('暂停注册'):tr('注册');
  if(signup.disabled&&signup.classList.contains('chosen'))$('#signin').click();
  $('#inviteLabel').hidden=!(inviteRequired&&signup.classList.contains('chosen'));
  $('#inviteCode').required=!$('#inviteLabel').hidden;
}
async function refreshSite(){
  if(sitePending)return;
  sitePending=true;
  try{
    sitePolicy=await api('site');
    showSitePolicy();
  }catch{/* Keep the last notice while reconnecting. */}
  finally{sitePending=false}
}
window.addEventListener('DOMContentLoaded',refreshSite);
document.addEventListener('visibilitychange',()=>{if(!document.hidden)refreshSite()});
setInterval(()=>{if(!document.hidden)refreshSite()},15000);

function cloudLogin(){
  const box=$('#start');
  box.className='welcome';
  box.innerHTML=`<section class="entry">
    <div class="scenery"><div class="brand"><span>${icon('chat',31)}</span>MyChat</div>
    <h1>${tr('把今天，')}<br>${tr('分享给朋友。')}</h1>
    <div class="helloMsg"><img src="/art/a2.svg" alt=""><span>${tr('周末一起去看海吗？')}</span></div>
    <div class="helloMsg replyMsg"><span>${tr('好呀，四点见！☀️')}</span><img src="/art/a1.svg" alt=""></div></div>
    <section class="loginPane"><div class="loginInside">
      <div class="siteNotice" role="status" hidden></div>
      <div class="authModes"><button id="signin">${tr('登录')}</button><button id="signup">${tr('注册')}</button>${MyChatI18n.selector()}</div>
      <form id="accountForm">
        <label>${tr('MyChat 账号')}<input id="handle" name="username" maxlength="24" required autocapitalize="none" autocomplete="username" spellcheck="false" placeholder="${tr('请输入账号')}"></label>
        <label id="nameLabel" hidden>${tr('昵称')}<input id="displayName" maxlength="40" autocomplete="nickname" placeholder="${tr('选填，默认使用账号')}"></label>
        <label id="inviteLabel" hidden>${tr('注册邀请码')}<input id="inviteCode" maxlength="64" autocomplete="off" autocapitalize="none" spellcheck="false" placeholder="${tr('请输入管理员发放的邀请码')}"></label>
        <label>${tr('密码')}<input id="password" name="password" required type="password" autocomplete="current-password" minlength="10" maxlength="96" placeholder="${tr('请输入密码')}"></label>
        <label id="factorLabel" hidden>${tr('动态验证码或恢复码')}<input id="factor" autocomplete="one-time-code" maxlength="48"></label>
        <div id="authError" role="alert"></div><button class="authSubmit" type="submit">${tr('登录网页版')}</button>
      </form>
      <button class="link" id="resetAccount">${tr('使用恢复码重设密码')}</button>
      <button class="link" id="emailRecovery" data-do="emailRecovery" hidden>${tr('通过邮箱重设密码')}</button>
      <p class="securityNote">${tr('普通消息保存在云端。敏感内容请使用加密发送。')}</p>
      ${platform||document.body.dataset.webOnly?'':`<div class="downloadTitle"><a href="/download">${tr('下载桌面客户端')}</a></div>${downloads()}`}
    </div></section></section>`;
  let register=false,reset=false;
  $('#resetAccount').onclick=()=>{
    mode(false);reset=true;$('#factorLabel').hidden=false;
    $('#password').placeholder=tr('请输入新密码');$('#password').autocomplete='new-password';
    $('.authSubmit').textContent=tr('重设密码并退出所有旧设备');
    $('#authError').textContent=tr('填写账号、新密码和一次性恢复码。重设将停用旧的两步验证和恢复码。');
  };
  function mode(create){
    register=create;reset=false;$('#factorLabel').hidden=true;
    $('#signin').classList.toggle('chosen',!create);$('#signup').classList.toggle('chosen',create);
    $('#nameLabel').hidden=!create;
    $('#handle').placeholder=create?tr('3–24 位，字母开头，可用数字和下划线'):tr('请输入账号');
    $('#password').placeholder=create?tr('请输入至少 10 位密码'):tr('请输入密码');
    $('#password').autocomplete=create?'new-password':'current-password';
    $('.authSubmit').textContent=create?tr('注册并登录'):tr('登录');
    $('#authError').textContent='';
    showSitePolicy();
  }
  $('#signin').onclick=()=>mode(false);$('#signup').onclick=()=>mode(true);
  mode(location.search.includes('register'));
  $('#accountForm').onsubmit=async ev=>{
    ev.preventDefault();
    const button=$('.authSubmit');if(button.disabled)return;
    button.disabled=true;$('#authError').textContent='';
    try{
      await api(reset?'reset':register?'register':'login',{code:$('#factor').value.trim(),recovery:$('#factor').value.trim(),
        handle:$('#handle').value,password:$('#password').value,name:register?$('#displayName').value:'',
        inviteCode:register?$('#inviteCode').value.trim():''});
      $('#password').value='';
      const state=await api('state');setup(state);if(!state.deleteAfter)box.replaceChildren();
    }catch(err){if(err.status===401)$('#factorLabel').hidden=false;if(err.status===403||err.status===503)refreshSite();$('#authError').textContent=err.message||tr('连接失败，请重试')}
    finally{button.disabled=false}
  };
}
