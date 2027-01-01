'use strict';

const byId=id=>document.getElementById(id);
const number=new Intl.NumberFormat('zh-CN');
const decimal=new Intl.NumberFormat('zh-CN',{maximumFractionDigits:1});
const time=new Intl.DateTimeFormat('zh-CN',{dateStyle:'short',timeStyle:'medium'});
const typeNames={text:'文本',image:'图片',video:'视频',voice:'语音',file:'文件',sealed:'加密消息',poll:'投票',
  points:'积分',revoked:'已撤回',unknown:'未知'};
const actionNames={disable:'停用账号',enable:'启用账号',signout:'退出所有设备',access:'角色与配额',
  settings:'站点设置',invite:'生成邀请码',revoke:'撤销邀请码',redeem:'使用邀请码'};
const roleNames={admin:'管理员',moderator:'用户管理人员',monitor:'监控员',user:'普通用户'};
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
  return `${number.format(Math.floor(seconds/86400))} 天 ${Math.floor(seconds/3600)%24} 小时 ${Math.floor(seconds/60)%60} 分 ${Math.floor(seconds)%60} 秒`;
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
      hideCode();
      for(const id of ['service','application','messages','attachments','users','invitations','audit','history','charts','alerts'])
        byId(id).replaceChildren();
      for(const el of document.querySelectorAll('[data-admin],[data-accounts]'))el.hidden=true;
    }
    const data=response.headers.get('content-type')?.includes('application/json')?await response.json():null;
    throw new Error(data?.error||`请求失败 (${response.status})`);
  }
  return response.json();
}

function cards(id,entries){
  byId(id).replaceChildren(...entries.map(([key,value])=>{
    const card=node('div');
    card.append(node('dt',key),node('dd',value));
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
  const serviceState=status==='ok'?'运行中':status==='storage-write-stopped'?'降级：数据库写入已停止':'维护中';
  byId('alerts').hidden=!alerts.length;
  byId('alerts').textContent=alerts.length?'服务器告警 · '+alerts.join('；'):'';
  const disk=diskAvailableBytes==null||diskTotalBytes==null?'不可用':`${bytes(diskAvailableBytes)} / ${bytes(diskTotalBytes)}`;
  cards('service',[
    ['服务状态',`${serviceState} · v${version}`],['已运行',uptime(uptimeSeconds)],
    ['系统与运行时',`${operatingSystem} · ${framework}`],['可用逻辑处理器',number.format(logicalProcessors)],
    ['进程 CPU',`${decimal.format(cpuPercent)}%`],['进程内存',bytes(workingSetBytes)],
    ['托管内存',framework==='Rust'?'不适用':bytes(managedMemoryBytes)],['数据卷可用 / 总量',disk],
    ['已完成请求',number.format(traffic.completedRequests)],['进行中请求',number.format(traffic.inFlightRequests)],
    ['HTTP 5xx',number.format(traffic.serverErrors)],
    ['平均请求耗时',traffic.timedRequests?`${decimal.format(traffic.averageRequestMs)} ms`:'暂无样本']
  ]);
  cards('application',[
    ['注册账号',number.format(application.accounts)],['近期在线',number.format(application.onlineAccounts)],
    ['停用账号',number.format(application.blockedAccounts)],['会话记录',number.format(application.conversations)],
    ['消息记录',number.format(application.messages)],['含附件的消息',number.format(application.messagesWithAttachments)],
    ['已登记附件',number.format(application.attachments)],['附件总大小',bytes(application.attachmentBytes)]
  ]);
  const byCount=(a,b)=>b[1]-a[1];
  const messages=Object.entries(application.messagesByType).sort(byCount)
    .map(([kind,count])=>[Object.hasOwn(typeNames,kind)?typeNames[kind]:kind,number.format(count)]);
  const attachments=Object.entries(application.attachmentsByType).sort((a,b)=>b[1].count-a[1].count)
    .map(([kind,item])=>[Object.hasOwn(typeNames,kind)?typeNames[kind]:kind,number.format(item.count),bytes(item.bytes)]);
  rows('messages',messages.length?messages:[['暂无消息记录']],2);
  rows('attachments',attachments.length?attachments:[['暂无附件记录']],3);
  byId('refresh-status').textContent=`进程采样 ${time.format(new Date(sampledAt))} · 应用采样 ${time.format(new Date(application.sampledAt))} · 每 15 秒刷新`;
}

function showHistory(){
  const cutoff=Date.now()-Number(byId('range').value)*3600000;
  const points=samples.filter(item=>Date.parse(item.sampledAt)>=cutoff);
  const stamp=item=>time.format(new Date(item.sampledAt));
  byId('history-summary').textContent=points.length?
    `${stamp(points[0])} — ${stamp(points.at(-1))} · ${points.length} 次采样 · ${points.filter(p=>p.alerts.length).length} 次有告警`:'暂无采样';
  const percent=n=>decimal.format(n)+'%';
  const metrics=[
    ['CPU 峰值',p=>p.cpuPercent,percent,100],
    ['内存峰值',p=>p.workingSetBytes,bytes],
    ['磁盘占用峰值',p=>p.diskTotalBytes?100*(1-p.diskAvailableBytes/p.diskTotalBytes):null,percent,100]
  ];
  byId('charts').replaceChildren(...metrics.map(([name,read,format,ceiling])=>{
    const values=points.map(read).filter(Number.isFinite);
    const peak=Math.max(...values,0),max=ceiling||peak||1;
    const card=node('div',name+' · '+(values.length?format(peak):'不可用'));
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
    p.diskAvailableBytes==null?'不可用':bytes(p.diskAvailableBytes),`${p.requests} / ${p.serverErrors}`,p.alerts.join('；')||'—']):[['暂无采样']],6);
}

function showUsers(){
  const query=byId('search').value.trim().toLowerCase();
  const displayed=users.filter(user=>!query||[user.id,user.handle,user.name].some(value=>value.toLowerCase().includes(query)));
  if(!displayed.length){rows('users',[['没有符合条件的账号']],6);return}
  byId('users').replaceChildren(...displayed.map(user=>{
    const row=node('tr');
    const account=node('td',user.handle);
    account.append(node('small',user.id));
    const controls=node('td');
    const actions=user.blocked?['enable']:['disable','signout'];
    if(role==='admin')actions.push('access');
    if(user.administrator||role!=='admin'&&user.role!=='user')controls.textContent='受保护';
    else for(const action of actions){
      const button=node('button',actionNames[action]);
      button.type='button';
      button.disabled=acting;
      button.setAttribute('aria-label',`${actionNames[action]}：${user.handle}`);
      button.addEventListener('click',()=>action==='access'?editAccess(user):manageUser(user,action));
      controls.append(button);
    }
    const usage=node('td',`${bytes(user.usedBytes)} / ${user.quotaBytes?bytes(user.quotaBytes):'不限'}`);
    if(user.inheritQuota)usage.append(node('small','站点默认'));
    if(user.quotaBytes&&user.usedBytes>=user.quotaBytes)usage.className='warning';
    row.append(account,node('td',user.name),node('td',`${user.blocked?'已停用':user.online?'在线':'离线'} · ${roleNames[user.role]}`),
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

function showInvitations(list){
  if(!list.length){rows('invitations',[['尚未发放邀请码']],4);return}
  byId('invitations').replaceChildren(...list.reverse().map(item=>{
    const row=node('tr'),controls=node('td');
    const expired=Date.parse(item.expiresAt)<=Date.now();
    if(expired||!item.remaining)controls.textContent=expired?'已过期':'已用完';
    else{
      const button=node('button','撤销');
      button.addEventListener('click',()=>{
        if(confirm(`确认撤销 ${item.id}？`))change('invitations/revoke',{id:item.id},hideCode);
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
    actionNames[event.action]||event.action,account(event.target),event.detail])
    .filter(row=>!query||row.join(' ').toLowerCase().includes(query));
  rows('audit',entries.length?entries:[['没有符合条件的记录']],5);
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
    if(role==='admin')paths.push('settings','invitations','audit');
    const values=await Promise.all(paths.map(path=>api(path)));
    if(accessLost||version!==actionVersion||acting)return;
    const [history,accounts,access,settings,invitations,audit]=values;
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
      showSettings(settings);showInvitations(invitations);showAudit();
      for(const el of document.querySelectorAll('[data-admin]'))el.hidden=false;
    }
  }catch(error){
    showError(error);
    byId('refresh-status').textContent=accessLost?'无权访问或登录已失效':'部分数据刷新失败，已有数据可能过期';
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
  if(!window.confirm(`确认${actionNames[action]}：${user.handle}？`))return;
  change('users/action',{id:user.id,action},()=>{
    byId('action-status').textContent=`已${actionNames[action]}：${user.handle}`;
  });
}

function editAccess(user){
  byId('access-title').textContent='角色与配额 · '+user.handle;
  byId('account-role').value=user.role;
  byId('quota').value=user.inheritQuota?'':user.quotaBytes/MiB;
  byId('edit-access').onsubmit=event=>{
    event.preventDefault();
    const quota=byId('quota').value;
    byId('access').close();
    change('users/access',{id:user.id,role:byId('account-role').value,
      ...(quota===''?{inheritQuota:true}:{quotaBytes:Math.round(Number(quota)*MiB)})},()=>{
      byId('action-status').textContent='已更新角色与配额：'+user.handle;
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
  byId('settings-status').textContent='尚未保存';
});
byId('settings').addEventListener('submit',event=>{
  event.preventDefault();
  if(byId('maintenance').checked&&!confirm('维护模式会暂停非管理员的访问，确认继续？'))return;
  const settings={};
  for(const field of event.target.elements){
    if(!field.id)continue;
    settings[field.id]=field.type==='checkbox'?field.checked:field.type==='number'?field.valueAsNumber:field.value;
  }
  settings.defaultQuotaBytes=Math.round(settings.defaultQuotaBytes*MiB);
  change('settings',settings,()=>{
    settingsDirty=false;
    byId('settings-status').textContent='站点设置已保存';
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
setInterval(()=>{if(!document.hidden)refresh()},15000);
refresh();
