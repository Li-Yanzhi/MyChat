'use strict';

const byId=id=>document.getElementById(id);
const number=new Intl.NumberFormat(MyChatI18n.locale);
const decimal=new Intl.NumberFormat(MyChatI18n.locale,{maximumFractionDigits:1});
const time=new Intl.DateTimeFormat(MyChatI18n.locale,{dateStyle:'short',timeStyle:'medium'});
const typeNames={text:tr('文本'),image:tr('图片'),video:tr('视频'),voice:tr('语音'),file:tr('文件'),
  sealed:tr('加密消息'),poll:tr('投票'),bundle:tr('聊天记录'),points:tr('积分'),revoked:tr('已撤回'),unknown:tr('未知')};
const actionNames={disable:tr('停用账号'),enable:tr('启用账号'),signout:tr('退出所有设备'),access:tr('角色与配额'),
  settings:tr('站点设置'),ai:tr('AI 服务'),invite:tr('生成邀请码'),revoke:tr('撤销邀请码'),redeem:tr('使用邀请码')};
const roleNames={admin:tr('管理员'),moderator:tr('用户管理人员'),monitor:tr('监控员'),user:tr('普通用户')};
const MiB=1024*1024;
let users=[],events=[],samples=[],role='',settingsDirty=false,refreshing=false,acting=false,accessLost=false,actionVersion=0;

function node(tag,text){
  const element=document.createElement(tag);
  if(text!==undefined)element.textContent=text;
  return element;
}

function bytes(value){
  const units=['B','KiB','MiB','GiB','TiB','PiB'];
  let unit=0;
  while(value>=1024&&unit<units.length-1){value/=1024;unit++}
  return `${decimal.format(value)} ${units[unit]}`;
}

function uptime(seconds){
  return tr('{0} 天 {1} 小时 {2} 分 {3} 秒',number.format(Math.floor(seconds/86400)),
    Math.floor(seconds/3600)%24,Math.floor(seconds/60)%60,Math.floor(seconds)%60);
}

// The server stores monitoring alerts and audit details as Chinese text, including past samples.
function alertText(alerts){
  return alerts.map(text=>{
    let match;
    if((match=text.match(/^进程 CPU 已达 (\d+)%$/)))return tr('进程 CPU 已达 {0}%',match[1]);
    if((match=text.match(/^数据卷可用空间不超过 (\d+)%$/)))return tr('数据卷可用空间不超过 {0}%',match[1]);
    if((match=text.match(/^上个采样周期有 (\d+) 次 HTTP 5xx$/)))return tr('上个采样周期有 {0} 次 HTTP 5xx',match[1]);
    return tr(text);
  }).join(MyChatI18n.locale==='en'?'; ':'；');
}

function auditDetail(detail){
  if(!detail)return '';
  return detail.split('，').map(text=>{
    let match;
    if((match=text.match(/^撤销会话 (\d+)$/)))return tr('撤销会话 {0}',match[1]);
    if((match=text.match(/^默认配额 (\d+) B$/)))return tr('默认配额 {0} B',match[1]);
    if((match=text.match(/^CPU (\d+)% \/ 磁盘可用 (\d+)%$/)))return tr('CPU {0}% / 磁盘可用 {1}%',match[1],match[2]);
    if((match=text.match(/^角色 (user|monitor|moderator)$/)))return tr('角色 {0}',roleNames[match[1]]);
    if((match=text.match(/^配额 (\d+) B$/)))return tr('配额 {0} B',match[1]);
    if((match=text.match(/^(\d+) 次 \/ (\d+) 小时$/)))return tr('{0} 次 / {1} 小时',match[1],match[2]);
    return tr(text);
  }).join(MyChatI18n.locale==='en'?', ':'，');
}

async function api(path,body){
  const options=body===undefined?{}:{method:'POST',
    headers:{'Content-Type':'application/json','X-MyChat-Client':'1'},body:JSON.stringify(body)};
  const response=await fetch(`/api/admin/${path}`,options);
  if(!response.ok){
    if(response.status===401||(body===undefined&&[403,404].includes(response.status))){
      accessLost=true;
      users=[];events=[];samples=[];
      byId('access').close();
      byId('ai-services').replaceChildren();
      hideCode();
      for(const id of ['service','application','messages','attachments','users','invitations','audit','history','charts','alerts'])
        byId(id).replaceChildren();
      for(const el of document.querySelectorAll('[data-admin],[data-accounts]'))el.hidden=true;
    }
    const data=response.headers.get('content-type')?.includes('application/json')?await response.json():null;
    throw new Error(data?.error?tr(data.error):tr('请求失败 ({0})',response.status));
  }
  return response.json();
}

function cards(id,entries){
  byId(id).replaceChildren(...entries.map(([key,value])=>{
    const card=node('div');
    card.append(node('dt',tr(key)),node('dd',value));
    return card;
  }));
}

function rows(id,entries,columns){
  byId(id).replaceChildren(...entries.map(values=>{
    const row=node('tr');
    row.append(...values.map(value=>node('td',value)));
    if(values.length===1)row.firstChild.colSpan=columns;
    return row;
  }));
}

function showStatus({status,version,runtime,traffic,application,alerts}){
  const {operatingSystem,framework,logicalProcessors,cpuPercent,workingSetBytes,managedMemoryBytes,
    diskAvailableBytes,diskTotalBytes,uptimeSeconds,sampledAt}=runtime;
  const serviceState=status==='ok'?tr('运行中'):status==='storage-write-stopped'?tr('降级：数据库写入已停止'):tr('维护中');
  byId('alerts').hidden=!alerts.length;
  byId('alerts').textContent=alerts.length?tr('服务器告警 · {0}',alertText(alerts)):'';
  const disk=diskAvailableBytes==null||diskTotalBytes==null?tr('不可用'):`${bytes(diskAvailableBytes)} / ${bytes(diskTotalBytes)}`;
  cards('service',[
    ['服务状态',`${serviceState} · v${version}`],['已运行',uptime(uptimeSeconds)],
    ['系统与运行时',`${operatingSystem} · ${framework}`],['可用逻辑处理器',number.format(logicalProcessors)],
    ['进程 CPU',`${decimal.format(cpuPercent)}%`],['进程内存',bytes(workingSetBytes)],
    ['托管内存',framework==='Rust'?tr('不适用'):bytes(managedMemoryBytes)],['数据卷可用 / 总量',disk],
    ['已完成请求',number.format(traffic.completedRequests)],['进行中请求',number.format(traffic.inFlightRequests)],
    ['HTTP 5xx',number.format(traffic.serverErrors)],
    ['平均请求耗时',traffic.timedRequests?`${decimal.format(traffic.averageRequestMs)} ms`:tr('暂无样本')]
  ]);
  cards('application',[
    ['注册账号',number.format(application.accounts)],['近期在线',number.format(application.onlineAccounts)],
    ['已停用账号',number.format(application.blockedAccounts)],['会话记录',number.format(application.conversations)],
    ['消息记录',number.format(application.messages)],['含附件的消息',number.format(application.messagesWithAttachments)],
    ['已登记附件',number.format(application.attachments)],['附件总大小',bytes(application.attachmentBytes)]
  ]);
  const byCount=(a,b)=>b[1]-a[1];
  const messages=Object.entries(application.messagesByType).sort(byCount)
    .map(([kind,count])=>[Object.hasOwn(typeNames,kind)?typeNames[kind]:kind,number.format(count)]);
  const attachments=Object.entries(application.attachmentsByType).sort((a,b)=>b[1].count-a[1].count)
    .map(([kind,item])=>[Object.hasOwn(typeNames,kind)?typeNames[kind]:kind,number.format(item.count),bytes(item.bytes)]);
  rows('messages',messages.length?messages:[[tr('暂无消息记录')]],2);
  rows('attachments',attachments.length?attachments:[[tr('暂无附件记录')]],3);
  byId('refresh-status').textContent=tr('进程采样 {0} · 应用采样 {1} · 每 15 秒刷新',
    time.format(new Date(sampledAt)),time.format(new Date(application.sampledAt)));
}

function showHistory(){
  const cutoff=Date.now()-Number(byId('range').value)*3600000;
  const points=samples.filter(item=>Date.parse(item.sampledAt)>=cutoff);
  const stamp=item=>time.format(new Date(item.sampledAt));
  byId('history-summary').textContent=points.length?
    tr('{0} — {1} · {2} 次采样 · {3} 次有告警',stamp(points[0]),stamp(points.at(-1)),
      number.format(points.length),number.format(points.filter(p=>p.alerts.length).length)):tr('暂无采样');
  const percent=n=>decimal.format(n)+'%';
  const metrics=[
    ['CPU 峰值',p=>p.cpuPercent,percent,100],
    ['内存峰值',p=>p.workingSetBytes,bytes],
    ['磁盘占用峰值',p=>p.diskTotalBytes?100*(1-p.diskAvailableBytes/p.diskTotalBytes):null,percent,100]
  ];
  byId('charts').replaceChildren(...metrics.map(([name,read,format,ceiling])=>{
    const values=points.map(read).filter(Number.isFinite);
    const peak=Math.max(...values,0),max=ceiling||peak||1;
    const card=node('div',tr(name)+' · '+(values.length?format(peak):tr('不可用')));
    const canvas=node('canvas');
    canvas.setAttribute('aria-hidden','true');
    canvas.width=600;canvas.height=130;
    const ctx=canvas.getContext('2d');
    ctx.fillStyle=getComputedStyle(document.documentElement).getPropertyValue('--accent');
    const width=canvas.width/Math.max(points.length,1);
    points.forEach((point,i)=>{
      const value=read(point);
      if(!Number.isFinite(value))return;
      ctx.fillRect(i*width,canvas.height,Math.max(width-1,1),-Math.max(2,canvas.height*value/max));
    });
    card.append(canvas);
    return card;
  }));
  rows('history',points.length?points.reverse().map(p=>[stamp(p),percent(p.cpuPercent),bytes(p.workingSetBytes),
    p.diskAvailableBytes==null?tr('不可用'):bytes(p.diskAvailableBytes),`${p.requests} / ${p.serverErrors}`,alertText(p.alerts)||'—']):[[tr('暂无采样')]],6);
}

function showUsers(){
  const query=byId('search').value.trim().toLowerCase();
  const displayed=users.filter(user=>!query||[user.id,user.handle,user.name].some(value=>value.toLowerCase().includes(query)));
  if(!displayed.length){rows('users',[[tr('没有符合条件的账号')]],6);return}
  byId('users').replaceChildren(...displayed.map(user=>{
    const row=node('tr');
    const account=node('td',user.handle);
    account.append(node('small',user.id));
    const controls=node('td');
    const actions=user.blocked?['enable']:['disable','signout'];
    if(role==='admin')actions.push('access');
    if(user.administrator||role!=='admin'&&user.role!=='user')controls.textContent=tr('受保护');
    else for(const action of actions){
      const button=node('button',actionNames[action]);
      button.type='button';
      button.disabled=acting;
      button.setAttribute('aria-label',tr('{0}：{1}',actionNames[action],user.handle));
      button.addEventListener('click',()=>action==='access'?editAccess(user):manageUser(user,action));
      controls.append(button);
    }
    const usage=node('td',`${bytes(user.usedBytes)} / ${user.quotaBytes?bytes(user.quotaBytes):tr('不限')}`);
    if(user.inheritQuota)usage.append(node('small',tr('站点默认')));
    if(user.quotaBytes&&user.usedBytes>=user.quotaBytes)usage.className='warning';
    row.append(account,node('td',user.name),node('td',`${user.blocked?tr('已停用'):user.online?tr('在线'):tr('离线')} · ${roleNames[user.role]}`),
      node('td',number.format(user.activeSessions)),usage,controls);
    return row;
  }));
}

function showError(error){
  const message=byId('error');
  message.textContent=error.message;
  message.hidden=false;
}

function showSettings(settings){
  if(settingsDirty)return;
  for(const field of byId('settings').elements){
    if(!field.id)continue;
    if(field.type==='checkbox')field.checked=settings[field.id];
    else field.value=field.id==='defaultQuotaBytes'?settings.defaultQuotaBytes/MiB:settings[field.id];
  }
}

const aiDirty=new Set();
for(const [service,title,url] of [
  ['chat',tr('对话模型'),'https://api.openai.com/v1/chat/completions'],
  ['transcription',tr('语音转文字'),'https://api.openai.com/v1/audio/transcriptions']
]){
  const form=node('form');
  form.id='ai-'+service;
  form.autocomplete='off';
  form.innerHTML=`<h3>${title}</h3>
    <label><input type="checkbox" name="enabled"> ${tr('启用')}</label>
    <label>${tr('接口地址')}<input type="url" name="endpoint" maxlength="2048" placeholder="${url}"></label>
    <label>${tr('模型名称')}<input name="model" maxlength="200"></label>
    <label>${tr('密钥')} <small></small><input name="key" type="password" autocomplete="new-password" maxlength="4096"></label>
    <label><input name="clearKey" type="checkbox"> ${tr('清除密钥并关闭服务')}</label>
    <button type="submit">${tr('保存')}</button> <span role="status"></span>`;
  const f=form.elements,status=form.querySelector('[role=status]');
  form.oninput=()=>{
    aiDirty.add(service);
    status.textContent=tr('尚未保存');
    if(f.clearKey.checked){f.enabled.checked=false;f.key.value=''}
    f.enabled.disabled=f.key.disabled=f.clearKey.checked;
  };
  form.onsubmit=event=>{
    event.preventDefault();
    const body={service,enabled:f.enabled.checked,endpoint:f.endpoint.value.trim(),model:f.model.value.trim(),
      key:f.key.value,clearKey:f.clearKey.checked};
    f.key.value='';
    change('ai',body,data=>{
      aiDirty.delete(service);
      showAI(data);
      status.textContent=tr('AI 服务已保存');
    });
  };
  byId('ai-services').append(form);
}

function showAI(config){
  for(const [service,item] of Object.entries(config)){
    if(aiDirty.has(service))continue;
    const form=byId('ai-'+service),f=form.elements;
    f.enabled.checked=item.enabled;
    f.endpoint.value=item.endpoint;
    f.model.value=item.model;
    f.key.value='';
    f.clearKey.checked=f.enabled.disabled=f.key.disabled=false;
    form.querySelector('small').textContent=item.hasKey?tr('已配置'):tr('未配置');
  }
}

function showInvitations(list){
  if(!list.length){rows('invitations',[[tr('尚未发放邀请码')]],4);return}
  byId('invitations').replaceChildren(...list.reverse().map(item=>{
    const row=node('tr'),controls=node('td');
    const expired=Date.parse(item.expiresAt)<=Date.now();
    if(expired||!item.remaining)controls.textContent=expired?tr('已过期'):tr('已用完');
    else{
      const button=node('button',tr('撤销'));
      button.addEventListener('click',()=>{
        if(confirm(tr('确认撤销 {0}？',item.id)))change('invitations/revoke',{id:item.id},hideCode);
      });
      controls.append(button);
    }
    row.append(node('td',item.id),node('td',time.format(new Date(item.expiresAt))),
      node('td',`${item.remaining} / ${item.uses}`),controls);
    return row;
  }));
}

function showAudit(){
  const names=new Map(users.map(user=>[user.id,user.handle]));
  const account=id=>names.has(id)?`${names.get(id)} · ${id}`:id;
  const query=byId('audit-search').value.trim().toLowerCase();
  const entries=events.map(event=>[time.format(new Date(event.at)),account(event.actor),
    actionNames[event.action]||event.action,account(event.target),auditDetail(event.detail)])
    .filter(row=>!query||row.join(' ').toLowerCase().includes(query));
  rows('audit',entries.length?entries:[[tr('没有符合条件的记录')]],5);
}

async function refresh(){
  if(refreshing||acting||accessLost)return;
  refreshing=true;
  const version=actionVersion;
  byId('refresh').disabled=true;
  byId('error').hidden=true;
  try{
    const status=await api('status');
    if(accessLost||version!==actionVersion||acting)return;
    if(role&&role!==status.role){location.reload();return}
    role=status.role;
    byId('role').textContent=roleNames[role];
    showStatus(status);
    const paths=['history'];
    if(role!=='monitor')paths.push('users','access');
    if(role==='admin')paths.push('settings','invitations','audit','ai');
    const values=await Promise.all(paths.map(path=>api(path)));
    if(accessLost||version!==actionVersion||acting)return;
    const [history,accounts,access,settings,invitations,audit,ai]=values;
    if(!samples.length||history.at(-1)?.sampledAt!==samples.at(-1)?.sampledAt){
      samples=history;
      showHistory();
    }
    if(accounts){
      const permissions=new Map(access.map(item=>[item.id,item]));
      users=accounts.filter(user=>permissions.has(user.id)).map(user=>({...user,...permissions.get(user.id)}));
      showUsers();
      for(const el of document.querySelectorAll('[data-accounts]'))el.hidden=false;
    }
    if(settings){
      events=audit;
      showSettings(settings);showInvitations(invitations);showAudit();showAI(ai);
      for(const el of document.querySelectorAll('[data-admin]'))el.hidden=false;
    }
  }catch(error){
    showError(error);
    byId('refresh-status').textContent=accessLost?tr('无权访问或登录已失效'):tr('部分数据刷新失败，已有数据可能过期');
  }finally{
    refreshing=false;
    byId('refresh').disabled=accessLost;
    if(version!==actionVersion&&!acting)refresh();
  }
}

async function change(path,body,done){
  if(acting||accessLost)return;
  acting=true;
  actionVersion++;
  byId('error').hidden=true;
  byId('action-status').textContent='';
  const buttons=document.querySelectorAll('button');
  for(const button of buttons)button.disabled=true;
  try{
    done(await api(path,body));
    acting=false;
    await refresh();
  }catch(error){
    showError(error);
    byId('error').scrollIntoView({block:'center'});
  }
  finally{
    acting=false;
    for(const button of buttons)button.disabled=accessLost;
  }
}

function manageUser(user,action){
  if(!window.confirm(tr('确认{0}：{1}？',actionNames[action],user.handle)))return;
  change('users/action',{id:user.id,action},()=>{
    byId('action-status').textContent=tr('已{0}：{1}',actionNames[action],user.handle);
  });
}

function editAccess(user){
  byId('access-title').textContent=tr('角色与配额')+' · '+user.handle;
  byId('account-role').value=user.role;
  byId('quota').value=user.inheritQuota?'':user.quotaBytes/MiB;
  byId('edit-access').onsubmit=event=>{
    event.preventDefault();
    const quota=byId('quota').value;
    byId('access').close();
    change('users/access',{id:user.id,role:byId('account-role').value,
      ...(quota===''?{inheritQuota:true}:{quotaBytes:Math.round(Number(quota)*MiB)})},()=>{
      byId('action-status').textContent=tr('已更新角色与配额：{0}',user.handle);
    });
  };
  byId('access').showModal();
}

function hideCode(){
  byId('issued').hidden=true;
  byId('code').value='';
}

byId('settings').addEventListener('input',()=>{
  settingsDirty=true;
  byId('settings-status').textContent=tr('尚未保存');
});
byId('settings').addEventListener('submit',event=>{
  event.preventDefault();
  if(byId('maintenance').checked&&!confirm(tr('维护模式会暂停非管理员的访问，确认继续？')))return;
  const settings={};
  for(const field of event.target.elements){
    if(!field.id)continue;
    settings[field.id]=field.type==='checkbox'?field.checked:field.type==='number'?field.valueAsNumber:field.value;
  }
  settings.defaultQuotaBytes=Math.round(settings.defaultQuotaBytes*MiB);
  change('settings',settings,()=>{
    settingsDirty=false;
    byId('settings-status').textContent=tr('站点设置已保存');
  });
});
byId('issue').addEventListener('submit',event=>{
  event.preventDefault();
  change('invitations',{uses:byId('uses').valueAsNumber,hours:byId('hours').valueAsNumber},item=>{
    byId('issued').hidden=false;
    byId('code').value=item.code;
    byId('code').select();
  });
});
byId('hide-code').addEventListener('click',hideCode);
byId('cancel-access').addEventListener('click',()=>byId('access').close());
byId('range').addEventListener('change',showHistory);
byId('audit-search').addEventListener('input',showAudit);
byId('search').addEventListener('input',showUsers);
byId('refresh').addEventListener('click',refresh);
MyChatI18n.beforeChange=()=>!acting&&((!settingsDirty&&!aiDirty.size&&byId('issued').hidden)||
  confirm(tr('切换语言将重新加载页面，未保存的更改和新邀请码将不再显示。继续吗？')));
document.addEventListener('DOMContentLoaded',()=>{
  setInterval(()=>{if(!document.hidden)refresh()},15000);
  refresh();
});
