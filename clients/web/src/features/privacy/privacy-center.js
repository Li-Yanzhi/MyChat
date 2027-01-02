'use strict';
MyChatI18n.add('en',{
  '隐私设置中心':'Privacy center','在线状态可见范围':'Who can see me online',
  '好友及会话成员':'Friends and chat members','仅好友':'Friends only','仅自己':'Only me',
  '陌生人消息':'Messages from strangers','接收好友申请及验证消息':'Allow requests and introductions',
  '只接收申请，不保留验证消息':'Allow requests without introductions','拒绝好友申请':'Decline all requests',
  '陌生人不能直接私聊。隐藏验证消息会清除已有验证文字；拒绝申请会清空待处理申请。':'Strangers cannot message you directly. Hiding introductions clears existing notes. Declining requests also clears pending requests.',
  '账号安全与自动锁定':'Account security and auto-lock','导出个人数据':'Export personal data',
  '下载未加密的 JSON，包含资料、偏好、本人发送的非限时记录、动态、积分及附件清单，不含文件内容和登录凭据。请妥善保管。':'Download unencrypted JSON with your profile, preferences, non-expiring sent messages, posts, points and a file inventory. File contents and login credentials are excluded. Keep this file safe.',
  '申请注销账号':'Request account deletion','注销冷静期':'Account deletion pending',
  '注销申请将立即暂停账号并退出其他设备。7 天内可以登录撤销。到期后清除个人资料、消息、动态和未被共享引用的文件。积分账本、他人的副本和外部备份不会一并删除。':'Access will be suspended and other devices signed out. Sign in within 7 days to cancel. Your profile, messages, posts and unshared files will then be removed. Points ledger entries, others’ copies and external backups remain.',
  '确认申请注销':'Confirm deletion request','撤销注销':'Cancel deletion',
  '账号已暂停，数据将在 {0} 后清理。':'Account suspended. Data will be removed after {0}.',
  '动态验证码（如已开启）':'Authenticator code (if enabled)',
  '账号正在注销冷静期':'Account deletion is pending.',
  '请先从服务器管理员名单移除此账号':'Remove this account from the server administrator list first.',
  '注销申请已失效或已过期':'Deletion request not found or expired.',
  '隐私设置无效':'Invalid privacy settings.',
  '对方已注销，无法发送新消息':'This account was deleted. New messages cannot be sent.',
  '限时消息':'Disappearing message','[限时消息]':'[Disappearing message]',
  '限时消息不可转发或引用':'Disappearing messages cannot be forwarded or quoted.',
  '限时消息仅支持单聊或群聊普通文字，时间为 10 秒至 365 天':'Only plain text in direct and group chats can disappear after 10 seconds to 365 days.',
  '全员已读后 {0} 秒销毁':'Disappears {0}s after everyone reads it',
  '阅后即焚':'After everyone reads','定时销毁':'After sending','销毁方式':'Start timer',
  '倒计时（秒）':'Countdown (seconds)','输入限时文字':'Enter disappearing text',
  '已读以回执为准（含标为已读）。仅发送时的收件人可见，退群者不再计入。会话保留期限仍生效，以较早时间为准。无法防止截屏。':'Read receipts include marking as read. Only original recipients can view this; members who leave no longer count. Earlier chat retention deadlines still apply. Screenshots cannot be prevented.'
});

shapes.hourglass='<path d="M5 3h14M5 21h14M7 3v4l10 10v4M17 3v4L7 17v4"/>';
const disappearing=m=>!!(m.burnAfterRead||m.destroyAfter);
let destructionTimer;
function scheduleDestruction(){
  clearTimeout(destructionTimer);
  const offset=db.serverTime-Date.now();
  function expire(){
    const time=Date.now()+offset;
    let changed=false,next=Infinity;
    for(const c of db.chats){
      for(const [index,m] of c.messages.entries()){
        if(!disappearing(m)||!m.expiresAt)continue;
        if(m.expiresAt>time){next=Math.min(next,m.expiresAt);continue}
        c.messages[index]={id:m.id,from:m.from,at:m.at,kind:'text',text:'',expired:true,revoked:true};
        changed=true;
      }
    }
    if(changed){closePop();render(false);if(drawer==='history')filterHistory()}
    if(Number.isFinite(next))destructionTimer=setTimeout(expire,Math.min(next-time,2147483647));
  }
  expire();
}

function privacyChoice(id,label,options,value){
  return `<label class="line"><span>${e(label)}</span><select id="${id}">${options.map(([key,title])=>
    `<option value="${key}"${key===value?' selected':''}>${e(title)}</option>`).join('')}</select></label>`;
}
actionMap.disappearing=()=>{
  const chat=selected;
  modal(tr('限时消息'),
    privacyChoice('destructionMode',tr('销毁方式'),[['burnAfterRead',tr('阅后即焚')],['destroyAfter',tr('定时销毁')]])+
    `<label>${tr('倒计时（秒）')}<div class="field"><input id="destructionSeconds" type="number" min="10" max="31536000" value="10"></div></label>
    <textarea id="disappearingText" class="messageInput" maxlength="16000" placeholder="${e(tr('输入限时文字'))}"></textarea>
    <p class="description">${tr('已读以回执为准（含标为已读）。仅发送时的收件人可见，退群者不再计入。会话保留期限仍生效，以较早时间为准。无法防止截屏。')}</p>`,
    tr('发送'),async()=>{
      const seconds=$('#destructionSeconds').valueAsNumber,text=$('#disappearingText').value.trim();
      if(!Number.isInteger(seconds)||seconds<10||seconds>31536000)throw new Error(tr('限时消息仅支持单聊或群聊普通文字，时间为 10 秒至 365 天'));
      if(!text)throw new Error(tr('输入限时文字'));
      await enqueue(chat,{kind:'text',text,[$('#destructionMode').value]:seconds});
    });
};

actionMap.privacyCenter=()=>{
  const policy=db.privacy||{};
  modal(tr('隐私设置中心'),
    privacyChoice('presence',tr('在线状态可见范围'),[['members',tr('好友及会话成员')],['friends',tr('仅好友')],['hidden',tr('仅自己')]],policy.presence)+
    privacyChoice('strangers',tr('陌生人消息'),[['requests',tr('接收好友申请及验证消息')],['silent',tr('只接收申请，不保留验证消息')],['deny',tr('拒绝好友申请')]],policy.strangers)+
    `<p class="description">${tr('陌生人不能直接私聊。隐藏验证消息会清除已有验证文字；拒绝申请会清空待处理申请。')}</p>`+
    line('accountSecurity',tr('账号安全与自动锁定'))+line('securityCenter',tr('安全、加密与备份'))+
    line('exportData',tr('导出个人数据'))+line('deleteAccount',tr('申请注销账号'),'','','danger'),
    tr('保存'),async()=>{
      await api('privacy',{actor:db.me,presence:$('#presence').value,strangers:$('#strangers').value});
      await refresh();
    });
};
actionMap.exportData=async()=>{
  const {otp}=await security();
  modal(tr('导出个人数据'),`<p class="description">${tr('下载未加密的 JSON，包含资料、偏好、本人发送的非限时记录、动态、积分及附件清单，不含文件内容和登录凭据。请妥善保管。')}</p>`+authFields(otp),tr('导出'),async()=>{
    const data=await api('exportData',credentials());
    downloadURL(URL.createObjectURL(new Blob([JSON.stringify(data,null,2)],{type:'application/json'})),`MyChat-${data.exportedAt}.json`,true);
  });
};
actionMap.deleteAccount=async()=>{
  const {otp}=await security();
  modal(tr('申请注销账号'),`<p class="description">${tr('注销申请将立即暂停账号并退出其他设备。7 天内可以登录撤销。到期后清除个人资料、消息、动态和未被共享引用的文件。积分账本、他人的副本和外部备份不会一并删除。')}</p>`+authFields(otp),
    tr('确认申请注销'),async()=>{
      await api('deleteAccount',credentials());
      location.reload();
    });
};
function showDeletion(due){
  const box=$('#start');
  box.className='welcome';
  box.innerHTML=`<section class="loginPane"><div class="loginInside">
    <h2>${tr('注销冷静期')}</h2><p>${tr('账号已暂停，数据将在 {0} 后清理。',fullTime(due))}</p>
    <form id="cancelDeletion">
      <label>${tr('当前账号密码')}<input type="password" autocomplete="current-password" required id="cancelPassword"></label>
      <label>${tr('动态验证码（如已开启）')}<input autocomplete="one-time-code" id="cancelCode"></label>
      <div id="authError" role="alert"></div>
      <button class="authSubmit" type="submit">${tr('撤销注销')}</button>
    </form><button class="link" data-do="leaveDeletion">${tr('退出登录')}</button>
  </div></section>`;
  $('#cancelDeletion').onsubmit=async ev=>{
    ev.preventDefault();
    const button=$('.authSubmit');
    button.disabled=true;
    try{
      await api('cancelDeletion',{password:$('#cancelPassword').value,code:$('#cancelCode').value.trim()});
      location.reload();
    }catch(error){$('#authError').textContent=error.message}
    finally{button.disabled=false}
  };
}
actionMap.leaveDeletion=async()=>{await api('logout',{});returnToLogin()};
