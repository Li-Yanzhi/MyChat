'use strict';
MyChatI18n.add('en',{
  '账号安全':'Account security','通过邮箱重设密码':'Reset password by email',
  '已验证的邮箱':'Verified email','绑定邮箱':'Link email','更换邮箱':'Change email',
  '解绑邮箱':'Remove email','邮箱地址':'Email address','邮箱验证码':'Email verification code',
  '发送验证码':'Send code','验证邮箱':'Verify email','发送后 10 分钟内有效，请勿转发。':'Valid for 10 minutes. Do not share this code.',
  '邮箱绑定完全自愿。验证后可用于重设密码和接收异常登录提醒。':'Email is optional. Verify it to reset your password and receive unusual sign-in alerts.',
  '若账号和已验证的邮箱匹配，请在 10 分钟内使用收到的验证码。已启用两步验证时，还需输入新的动态验证码。':'If the username and verified email match, use the emailed code within 10 minutes. If two-step verification is enabled, also enter a fresh authenticator code.',
  '动态验证码（启用两步验证时必填）':'Authenticator code (required for two-step verification)',
  '服务器未启用邮箱服务':'Email is not configured on this server.',
  '暂时无法发送邮件，请稍后再试':'Email is temporarily unavailable. Try again later.',
  '请输入有效的邮箱地址':'Enter a valid email address.',
  '邮箱验证码无效或已过期':'The email code is invalid or has expired.',
  '账号、邮箱验证码或动态验证码无效':'Invalid username, email code or authenticator code.',
  '登录历史':'Sign-in history','异常登录提醒':'Unusual sign-in alert',
  '检测到新设备、网段或密码重设，点击查看':'New device, network or password reset. Review now',
  '最近 20 次成功登录。新设备类型、新网段或重设密码会触发提醒。若非本人，请立即修改密码。':'Last 20 successful sign-ins. A new device type, network or password reset triggers an alert. Change your password immediately if you don’t recognize it.',
  '已查看':'Mark reviewed','暂无登录记录':'No sign-ins yet','重设密码':'Password reset',
  '修改密码':'Change password','新密码':'New password','修改密码后，其他设备将退出登录。':'Changing your password signs out other devices.',
  '新密码至少 10 位，且不能与原密码相同':'Choose a different password with at least 10 characters.',
  '自动锁定':'Auto-lock','自动锁定时间无效':'Invalid auto-lock timeout.',
  '关闭自动锁定':'Turn off auto-lock','{0} 分钟后锁定':'Lock after {0} min',
  '各设备单独计算空闲时间，锁定后需要重新登录。后台同步不会延长时间。':'Each device tracks inactivity separately. Sign in again after locking. Background sync does not extend the timer.',
  '应用已锁定，正在检查登录状态…':'App locked. Checking your session…'
});

(()=>{
  const note=text=>`<p class="description">${e(tr(text))}</p>`;
  const lockName=seconds=>seconds?tr('{0} 分钟后锁定',seconds/60):tr('关闭自动锁定');
  const settings=()=>api('accountSecurity',{});
  const emailCode=()=>field('emailCode',tr('邮箱验证码'),'text');
  const emailInput=label=>field('securityEmail',tr(label),'email');
  const newPassword=()=>`<label class="formLabel" for="newPassword">${tr('新密码')}</label>
    <div class="field"><input id="newPassword" type="password" autocomplete="new-password" maxlength="96" placeholder="${e(tr('请输入至少 10 位密码'))}"></div>`;
  const open=window.openAccountSecurity=async()=>{
    const s=await settings();
    modal(tr('账号安全'),note('邮箱绑定完全自愿。验证后可用于重设密码和接收异常登录提醒。')+
      (s.smtp?line('bindEmail',s.email?tr('更换邮箱'):tr('绑定邮箱'),e(s.email)):note('服务器未启用邮箱服务'))+
      (s.email?line('unbindEmail',tr('解绑邮箱'),s.smtp?'':e(s.email)):'')+
      line('changePassword',tr('修改密码'))+
      line('autoLock',tr('自动锁定'),e(lockName(s.lockSeconds)))+
      line('loginHistory',tr('登录历史'),s.alert?e(tr('异常登录提醒')):'')+
      line('devices',tr('登录设备管理'))+
      line('otpChange',s.otp?tr('停用两步验证'):tr('开启两步验证')));
  };
  async function confirmChange(action,title,content,button,extra=()=>({})){
    const {otp}=await settings();
    modal(tr(title),content+authFields(otp),tr(button),async()=>{
      await api(action,{...credentials(),...extra()});
      return open;
    });
  }
  Object.assign(actionMap,{
    accountSecurity:open,
    emailRecovery:()=>{
      modal(tr('通过邮箱重设密码'),field('recoveryHandle',tr('MyChat 账号'),'text')+
        emailInput('已验证的邮箱'),tr('发送验证码'),async()=>{
          const handle=$('#recoveryHandle').value.trim();
          await api('requestEmailReset',{handle,email:$('#securityEmail').value.trim()});
          return ()=>modal(tr('通过邮箱重设密码'),
            note('若账号和已验证的邮箱匹配，请在 10 分钟内使用收到的验证码。已启用两步验证时，还需输入新的动态验证码。')+
            emailCode()+newPassword()+
            field('emailOTP',tr('动态验证码（启用两步验证时必填）'),'text'),
            tr('重设密码并退出所有旧设备'),async()=>{
              await api('emailReset',{handle,password:$('#newPassword').value,
                emailCode:$('#emailCode').value.trim(),code:$('#emailOTP').value.trim()});
              location.reload();
            });
        });
      $('#recoveryHandle').value=$('#handle').value;
    },
    bindEmail:async()=>{
      const {otp,email}=await settings();
      modal(email?tr('更换邮箱'):tr('绑定邮箱'),emailInput('邮箱地址')+authFields(otp),tr('发送验证码'),async()=>{
        const email=$('#securityEmail').value.trim();
        await api('bindEmail',{...credentials(),email});
        return ()=>modal(tr('验证邮箱'),`<p class="handle">${e(email)}</p>`+
          note('发送后 10 分钟内有效，请勿转发。')+emailCode(),tr('确认'),async()=>{
            await api('verifyEmail',{emailCode:$('#emailCode').value.trim()});
            return open;
          });
      });
    },
    unbindEmail:()=>confirmChange('unbindEmail','解绑邮箱','','确认'),
    changePassword:()=>confirmChange('changePassword','修改密码',
      note('修改密码后，其他设备将退出登录。')+newPassword(),
      '确认',()=>({newPassword:$('#newPassword').value})),
    autoLock:async()=>{
      const {lockSeconds,otp}=await settings();
      const options=[0,60,300,900,3600].map(n=>
        `<option value="${n}" ${n===(lockSeconds||0)?'selected':''}>${e(lockName(n))}</option>`).join('');
      modal(tr('自动锁定'),note('各设备单独计算空闲时间，锁定后需要重新登录。后台同步不会延长时间。')+
        `<label class="formLabel">${tr('自动锁定')} <select id="lockSeconds">${options}</select></label>`+
        authFields(otp),tr('保存'),async()=>{
          await api('autoLock',{...credentials(),seconds:Number($('#lockSeconds').value)});
          await refresh();
          return open;
        });
    },
    loginHistory:async()=>{
      const {history,alert}=await settings();
      const labels={register:tr('注册'),login:tr('登录'),emailReset:tr('通过邮箱重设密码'),reset:tr('重设密码')};
      modal(tr('登录历史'),note('最近 20 次成功登录。新设备类型、新网段或重设密码会触发提醒。若非本人，请立即修改密码。')+
        line('changePassword',tr('修改密码'))+
        (history.map(h=>`<div class="device"><div>
          <b>${e(h.device.replace(/^浏览器/,tr('浏览器')))} · ${e(labels[h.action])}</b>
          <small>${e(new Date(h.at).toLocaleString(MyChatI18n.locale))} · ${e(h.network)}</small>
          ${h.unusual?`<strong>${tr('异常登录提醒')}</strong>`:''}</div></div>`).join('')||note('暂无登录记录')),
        alert?tr('已查看'):null,async()=>{await api('ackLoginAlert',{id:alert});await refresh()});
    }
  });

  const notice=document.createElement('button');
  notice.id='loginAlert';notice.hidden=true;
  notice.dataset.do='loginHistory';notice.setAttribute('aria-live','polite');
  notice.textContent=tr('检测到新设备、网段或密码重设，点击查看');
  document.body.append(notice);
  let interval=0,deadline=0,lastSent=0,timer,renewal,revision=0;
  function conceal(locked){
    document.documentElement.classList.toggle('accountLocked',locked);
    if(locked){
      document.documentElement.dataset.locked=tr('应用已锁定，正在检查登录状态…');
      unlocked=null;
      document.title='MyChat';
    }
  }
  function schedule(){
    clearTimeout(timer);
    if(interval)timer=setTimeout(check,Math.max(0,deadline-Date.now()));
  }
  async function check(activity=false){
    if(!db||!interval)return;
    const started=Date.now(),id=++revision;
    const expired=started>=deadline;
    if(expired)conceal(true);
    try{
      const touch=activity===true&&!expired;
      if(touch)lastSent=started;
      const status=touch?await api('activity',{}):await api('session');
      if(id!==revision)return;
      if(status.loggedIn===false||status.remaining<=0)return returnToLogin();
      if(!status.remaining)return location.reload();
      deadline=started+status.remaining*1000;
      if(Date.now()<deadline)conceal(false);
      schedule();
    }catch(error){
      if(id!==revision)return;
      if(error.status===401||error.status===403)return returnToLogin();
      clearTimeout(timer);
      timer=setTimeout(check,expired?3000:Math.max(0,deadline-Date.now()));
    }
  }
  function input(event){
    if(!db||!interval||!event.isTrusted||document.hidden||renewal)return;
    if(Date.now()>=deadline)return;
    renewal=setTimeout(()=>{
      renewal=null;
      if(!document.hidden)check(true);
    },Math.max(0,lastSent+5000-Date.now()));
  }
  function sync(){
    if(!db)return;
    notice.hidden=!db.loginAlert;
    if(interval===(db.lockSeconds||0))return;
    interval=db.lockSeconds||0;
    revision++;
    clearTimeout(timer);clearTimeout(renewal);renewal=null;
    if(!interval)return conceal(false);
    deadline=Date.now()+interval*1000;
    schedule();
    check();
  }
  for(const event of ['pointerdown','wheel','keydown','touchstart']){
    window.addEventListener(event,input,{capture:true,passive:true});
  }
  document.addEventListener('visibilitychange',()=>{if(!document.hidden&&interval)check()});
  window.addEventListener('pageshow',event=>{if(event.persisted&&interval)check()});
  const setupAccount=window.setup,updateAccount=window.applyUpdate;
  window.setup=state=>{setupAccount(state);if(state.me)sync()};
  window.applyUpdate=state=>{updateAccount(state);if(state.me)sync()};
})();
