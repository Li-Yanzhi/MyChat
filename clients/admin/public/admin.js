'use strict';

const byId=id=>document.getElementById(id);
const number=new Intl.NumberFormat('zh-CN');
const decimal=new Intl.NumberFormat('zh-CN',{maximumFractionDigits:1});
const time=new Intl.DateTimeFormat('zh-CN',{dateStyle:'short',timeStyle:'medium'});
const typeNames={text:'文本',image:'图片',video:'视频',voice:'语音',file:'文件',sealed:'加密消息',poll:'投票',
  points:'积分',revoked:'已撤回',unknown:'未知'};
const actionNames={disable:'停用账号',enable:'启用账号',signout:'退出所有设备'};
let users=[],refreshing=false,acting=false,accessLost=false,actionVersion=0;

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
      users=[];
      for(const id of ['service','application','messages','attachments','users'])byId(id).replaceChildren();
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

function showStatus({status,version,runtime,traffic,application}){
  const {operatingSystem,framework,logicalProcessors,cpuPercent,workingSetBytes,managedMemoryBytes,
    diskAvailableBytes,diskTotalBytes,uptimeSeconds,sampledAt}=runtime;
  const serviceState=status==='ok'?'运行中':status==='storage-write-stopped'?'降级：数据库写入已停止':status;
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

function showUsers(){
  const query=byId('search').value.trim().toLowerCase();
  const displayed=users.filter(user=>!query||[user.id,user.handle,user.name].some(value=>value.toLowerCase().includes(query)));
  if(!displayed.length){rows('users',[['没有符合条件的账号']],5);return}
  byId('users').replaceChildren(...displayed.map(user=>{
    const row=node('tr');
    const account=node('td',user.handle);
    account.append(node('small',user.id));
    const controls=node('td');
    if(user.administrator)controls.textContent='受保护';
    else for(const action of user.blocked?['enable']:['disable','signout']){
      const button=node('button',actionNames[action]);
      button.type='button';
      button.disabled=acting;
      button.setAttribute('aria-label',`${actionNames[action]}：${user.handle}`);
      button.addEventListener('click',()=>manageUser(user,action));
      controls.append(button);
    }
    row.append(account,node('td',user.name),node('td',user.blocked?'已停用':user.administrator?
      `管理员 · ${user.online?'在线':'离线'}`:user.online?'在线':'离线'),
      node('td',number.format(user.activeSessions)),controls);
    return row;
  }));
}

function showError(error){
  const message=byId('error');
  message.textContent=error.message;
  message.hidden=false;
}

async function refresh(){
  if(refreshing||acting||accessLost)return;
  refreshing=true;
  const version=actionVersion;
  byId('refresh').disabled=true;
  byId('error').hidden=true;
  try{
    const [status,accounts]=await Promise.allSettled([api('status'),api('users')]);
    if(!accessLost&&version===actionVersion&&!acting){
      if(status.status==='fulfilled')showStatus(status.value);
      if(accounts.status==='fulfilled'&&
        (!byId('users').children.length||JSON.stringify(users)!==JSON.stringify(accounts.value))){
        users=accounts.value;
        showUsers();
      }
    }
    const failures=[status,accounts].filter(result=>result.status==='rejected');
    if(failures.length){
      showError(new Error([...new Set(failures.map(result=>result.reason.message))].join('；')));
      byId('refresh-status').textContent=accessLost?'无权访问或登录已失效':'部分数据刷新失败，已有数据可能过期';
    }
  }finally{
    refreshing=false;
    byId('refresh').disabled=accessLost;
  }
}

async function manageUser(user,action){
  if(acting||accessLost)return;
  if(!window.confirm(`确认${actionNames[action]}：${user.handle}？`))return;
  acting=true;
  actionVersion++;
  byId('error').hidden=true;
  byId('action-status').textContent='';
  const buttons=byId('users').querySelectorAll('button');
  for(const button of buttons)button.disabled=true;
  try{
    const updated=await api('users/action',{id:user.id,action});
    users=users.map(item=>item.id===updated.id?updated:item);
    byId('action-status').textContent=`已${actionNames[action]}：${user.handle}`;
  }catch(error){showError(error)}
  finally{
    acting=false;
    if(!accessLost)showUsers();
    else byId('refresh').disabled=true;
  }
}

byId('search').addEventListener('input',showUsers);
byId('refresh').addEventListener('click',refresh);
setInterval(()=>{if(!document.hidden)refresh()},15000);
refresh();
