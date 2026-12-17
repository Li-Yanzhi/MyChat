'use strict';
Object.assign(shapes,{
  wallet:'<path d="M20 9V7H5a2 2 0 0 1-.35-4L17 1.8V7M3 5v13a2 2 0 0 0 2 2h15v-4"/><path d="M22 10.5h-5a2.5 2.5 0 0 0 0 5h5z"/><circle cx="17.5" cy="13" r=".5"/>',
  redPacket:'<rect x="4" y="2" width="16" height="20" rx="2.5"/><path d="M4 7q2 3 6 3m4 0q4 0 6-3"/><circle cx="12" cy="10.5" r="2.3"/>',
  payment:'<circle cx="12" cy="12" r="9.5"/><path d="M7 10h10l-3.5-3.5M17 14H7l3.5 3.5"/>',
  requestPoints:'<rect x="3" y="4" width="18" height="16" rx="3"/><path d="M12 7.5v9M8 12.5l4 4 4-4"/>'
});
const pointTitles={transfer:'转账',request:'收款',red:'普通红包',lucky:'拼手气红包'};
const pointSymbol={transfer:'payment',request:'requestPoints',red:'redPacket',lucky:'redPacket'};
const points=n=>Number(n).toLocaleString('zh-CN');
const packet=o=>o.kind==='red'||o.kind==='lucky';
const ownOrder=o=>o.from===db.me;
const orderFor=id=>db.wallet?.orders?.[id];
const virtualNote='站内虚拟积分 · 不可充值或提现';
const pointPreview=m=>{
  const o=orderFor(m.id);
  return o?('['+(packet(o)?'红包':pointTitles[o.kind])+'] '+(o.note||(packet(o)?'恭喜发财，大吉大利':points(o.total)+' 积分'))):'[历史红包]';
};
function pointStatus(o){
  if(o.status==='declined')return o.kind==='transfer'?'已退回':'已拒绝';
  if(o.status==='cancelled')return '已取消';
  if(o.kind!=='request'&&o.mine)return '已领取';
  if(o.status==='expired')return o.refund?'已过期 · 已退回 '+points(o.refund)+' 积分':'已过期';
  if(o.kind==='request')return o.status==='completed'?(ownOrder(o)?'已收款':'已支付'):(ownOrder(o)?'等待对方支付':'待支付');
  if(o.status==='completed')return packet(o)?'已领完':'对方已收款';
  return ownOrder(o)?(o.taken?'已领 '+o.taken+'/'+o.count+' 份':'等待领取'):'待领取';
}
function pointCard(m){
  const o=orderFor(m.id);
  if(!o)return '<span class="bubble">历史红包 · 仅发送时的群成员可领取</span>';
  const done=o.status!=='pending'||(o.mine&&!ownOrder(o));
  return `<button class="pointCard pt-${o.kind} ${done?'settled':''}" data-do="pointDetail" data-id="${e(o.id)}">
    <span class="pointFace">${icon(pointSymbol[o.kind],34)}<span><strong>${packet(o)?e(o.note||'恭喜发财，大吉大利'):points(o.total)+' 积分'}</strong>
    <small>${pointStatus(o)}</small></span></span><span class="pointFoot">MyChat · ${pointTitles[o.kind]}<span>虚拟积分</span></span></button>`;
}
function ledgerRow(o){
  let net=ownOrder(o)?-o.total+o.refund:o.mine;
  if(o.kind==='request')net=o.status==='completed'?(ownOrder(o)?o.total:-o.total):0;
  const name=ownOrder(o)?(chatBy(o.chat)?chatName(chatBy(o.chat)):'已退出的群聊'):display(o.from);
  return `<button class="ledgerRow" data-do="pointDetail" data-id="${e(o.id)}">
    <i class="pointMark pt-${o.kind}">${icon(pointSymbol[o.kind],20)}</i>
    <span class="label">${pointTitles[o.kind]} · ${e(name)}<small>${time(o.at)} · ${pointStatus(o)}</small></span>
    <b class="${net>0?'credit':''}">${net?(net>0?'+':'')+points(net):o.status==='pending'&&o.kind==='request'?points(o.total)+(ownOrder(o)?' 待收':' 待付'):'—'}</b></button>`;
}
function wallet(){
  const w=db.wallet,all=Object.values(w.orders).sort((a,b)=>b.at-a.at);
  const needsAction=o=>!ownOrder(o)&&o.status==='pending'&&!o.mine;
  const pending=all.filter(needsAction);
  modal('积分钱包',`<section class="balanceCard"><div>${icon('wallet',20)} 可用积分</div>
    <strong id="pointBalance">${points(w.balance)}</strong><small>${virtualNote}</small></section>
    <div class="pointShortcuts">${['transfer','request','red'].map(k=>`<button data-do="choosePointChat" data-id="${k}">${icon(pointSymbol[k],24)}${k==='red'?'发红包':pointTitles[k]}</button>`).join('')}</div>
    ${pending.length?`<h3>待处理 · ${pending.length}</h3>${pending.map(ledgerRow).join('')}`:''}
    <h3>积分明细</h3>${all.filter(o=>!needsAction(o)).map(ledgerRow).join('')}
    <div class="ledgerRow"><i class="pointMark">${icon('wallet',19)}</i><span class="label">初始积分<small>每个账号一次</small></span><b class="credit">+${points(w.welcome)}</b></div>`,null,null,'walletPanel');
}
function choosePointChat(kind){
  const list=everyChat().filter(c=>!isSelfChat(c)&&(kind==='red'||!isGroup(c)));
  if(!list.length)return addFriend();
  modal('选择'+(kind==='red'?'聊天':'好友'),`<div class="field">${icon('search',16)}<input class="filter" placeholder="搜索"></div>
    <div class="choices scroll">${list.map(c=>`<button class="checkRow" data-filter="${e(chatName(c))}" data-do="startPoints" data-id="${e(c.id)}" data-kind="${kind}">${chatAvatar(c,34)}<span class="label">${e(chatName(c))}</span></button>`).join('')}</div>`);
}
function pointForm(kind,c=current()){
  if(!c||isSelfChat(c)||c.members.length<2)return toast('请先添加群成员');
  const gift=packet({kind}),group=gift&&isGroup(c);
  const max=c.members.length-1;
  const label=gift?'发红包':pointTitles[kind];
  modal(label,`<div class="pointContact">${chatAvatar(c,38)}<span class="label">${e(chatName(c))}<small>${group?max+' 位群友可领取':'@'+e(user(others(c)[0]).handle)}</small></span></div>
    ${group?'<div class="pointChoice"><label><input type="radio" name="split" value="red" checked>普通红包</label><label><input type="radio" name="split" value="lucky">拼手气红包</label></div>':''}
    <label class="pointInput"><span id="amountLabel">${group?'每份':'积分'}</span><input id="pointAmount" type="text" inputmode="numeric" maxlength="7" placeholder="0" autocomplete="off"><span>积分</span></label>
    ${group?`<label class="pointInput">红包个数<input id="pointCount" type="text" inputmode="numeric" maxlength="4" value="${max}">个</label>`:''}
    <label class="field"><input id="pointNote" placeholder="${gift?'恭喜发财，大吉大利':'添加备注（选填）'}" maxlength="60" autocomplete="off"></label>
    <div class="pointSummary"></div><p class="pointHint">${kind==='request'?'需对方确认支付，24 小时后请求失效。':'24 小时未领取的积分自动退回。'}<br>${virtualNote}</p>`,'下一步',()=>{
      const draft=read();
      if(!Number.isSafeInteger(draft.amount)||draft.amount<1||draft.amount>1000000)throw new Error('请输入有效的正整数积分');
      if(!Number.isSafeInteger(draft.count)||draft.count<1||draft.count>max||draft.amount<draft.count)throw new Error('请检查红包个数，每份至少 1 积分');
      if(kind!=='request'&&draft.amount>db.wallet.balance)throw new Error('可用积分不足');
      return ()=>confirmPoints({...draft,actor:db.me,id:crypto.randomUUID(),chat:c.id},c);
    },'pointForm '+(gift?'giftForm':''));
  function read(){
    const type=group?$('input[name=split]:checked').value:kind;
    const integer=el=>/^[1-9]\d*$/.test(el.value.trim())?Number(el.value):0;
    const count=group?integer($('#pointCount')):1;
    const amount=integer($('#pointAmount'))*(type==='red'?count:1);
    const text=$('#pointNote').value.trim()||(gift?'恭喜发财，大吉大利':'');
    return {kind:type,count,amount,text};
  }
  function update(){
    const draft=read();
    if(group)$('#amountLabel').textContent=draft.kind==='lucky'?'总额':'每份';
    $('.pointSummary').textContent='合计 '+points(draft.amount)+' 积分'+(kind==='request'?'':' · 可用 '+points(db.wallet.balance));
  }
  $modal.querySelectorAll('input').forEach(el=>el.oninput=update);
  update();
}
function confirmPoints(data,c){
  const label=data.kind==='request'?'发起收款':packet(data)?'确认发红包':'确认转账';
  modal(label,`<div class="pointConfirm">${chatAvatar(c,52)}<h2>${e(chatName(c))}</h2>
    <strong>${points(data.amount)} <small>积分</small></strong>
    <p>${pointTitles[data.kind]}${packet(data)?' · '+data.count+' 份':''}${data.text?' · '+e(data.text):''}</p>
    <p class="pointHint">${data.kind==='request'?'等待对方确认后到账':'发送后将从可用积分中扣除，未领取部分自动退回'}<br>${virtualNote}</p></div>`,label,async()=>{
      await api('points',data);
      return async()=>{
        if(selected!==c.id||!active())openChat(c.id);
        await refresh();scrollBottom();
      };
    },'pointConfirmDialog '+(packet(data)?'giftForm':''));
}
let detailID='';
function pointDetail(id){
  const o=orderFor(id);
  if(!o)return toast('当前账号无法查看这笔交易');
  const gift=packet(o),sender=ownOrder(o),request=o.kind==='request';
  const waiting=o.status==='pending',canAct=waiting&&!sender&&!o.mine;
  const contact=sender?chatName(chatBy(o.chat)):display(o.from);
  const amount=gift&&!sender?o.mine:o.total;
  const action=canAct?(gift?'拆红包':request?'确认支付 '+points(o.total)+' 积分':'确认收款'):null;
  const secondary=waiting&&((!gift&&!sender)||(sender&&request));
  const sub=sender?'取消收款':request?'拒绝支付':'退回转账';
  const received=o.claims||[];
  const best=Math.max(0,...received.map(cl=>cl.amount));
  modal(pointTitles[o.kind],`<section class="pointReceipt ${gift?'envelope':''}">
    ${avatar(o.from,48)}<div>${e(sender?(gift?'发给 '+contact:request?'向 '+contact+' 收款':'转给 '+contact):contact+(gift?'的红包':request?' 向你收款':'的转账'))}</div>
    ${!gift?`<small>@${e(user(others(chatBy(o.chat))[0]).handle)}</small>`:''}
    ${o.note?`<h2>${e(o.note)}</h2>`:''}
    ${amount?`<strong>${points(amount)} <small>积分</small></strong>`:''}
    <p>${pointStatus(o)}</p>
    ${canAct&&gift?'<button data-do="ok" class="openGift" aria-label="拆红包">开</button>':''}
    </section>
    <p class="pointHint">${gift?`已领取 ${o.taken} / ${o.count} 份 · `:''}${waiting?time(o.expires)+' 到期':time(o.at)+' 发起'}<br>${virtualNote}</p>
    ${gift?received.map(cl=>`<div class="ledgerRow">${avatar(cl.user,29)}<span class="label">${e(display(cl.user))}${o.kind==='lucky'&&o.status==='completed'&&cl.amount===best?'<small>手气最佳</small>':''}</span><b>${points(cl.amount)} 积分</b></div>`).join(''):''}
    ${secondary?`<button class="pointDecline" data-do="pointDecline" data-id="${e(id)}">${sub}</button>`:''}
    <button class="pointDecline" data-do="wallet">查看积分钱包</button>`,
    gift?null:action,canAct?()=>settlePoints(o,request?'pay':'collect'):null,'pointDetail');
  detailID=id;
}
async function settlePoints(o,kind){
  await api('settle',{id:o.id,actor:db.me,chat:o.chat,kind});
  return async()=>{await refresh();pointDetail(o.id)};
}
function updateWalletModal(previous){
  if(modalBusy||!previous)return;
  if(modalKind==='pointDetail'&&JSON.stringify(previous.orders[detailID])!==JSON.stringify(orderFor(detailID)))pointDetail(detailID);
  if(modalKind==='walletPanel'&&JSON.stringify(previous)!==JSON.stringify(db.wallet))wallet();
}
Object.assign(actionMap,{
  wallet,choosePointChat,pointDetail,
  startPoints:(id,el)=>pointForm(el.dataset.kind,chatBy(id)),
  payment:(id,el)=>pop(el,[['transfer','转账','payment'],['requestPoints','发起收款','requestPoints'],['wallet','积分钱包','wallet']]),
  transfer:()=>pointForm('transfer'),requestPoints:()=>pointForm('request'),redPacket:()=>pointForm('red'),
  pointDecline(id){
    const o=orderFor(id);
    const label=ownOrder(o)?'取消收款':o.kind==='request'?'拒绝支付':'退回转账';
    ask(label,'确认'+label+'？此操作无法撤销。','确认',()=>settlePoints(o,ownOrder(o)?'cancel':'decline'));
  }
});
