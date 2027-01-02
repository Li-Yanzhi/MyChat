'use strict';
const notices={'zh-CN':'你有新消息，打开查看',en:'You have a new message. Open MyChat to read it.'};
async function chatTabs(){
  const tabs=await self.clients.matchAll({type:'window',includeUncontrolled:true});
  return tabs.filter(tab=>{
    const path=new URL(tab.url).pathname;
    return path==='/'||path==='/index.html';
  });
}
self.addEventListener('push',event=>event.waitUntil((async()=>{
  const tabs=await chatTabs();
  const language=new URL(self.location.href).searchParams.get('lang')||self.navigator.language.split('-')[0];
  if(!tabs.some(t=>t.focused))await self.registration.showNotification('MyChat',{body:notices[language]||notices['zh-CN'],tag:'mychat-inbox'});
})()));
self.addEventListener('notificationclick',event=>{
  event.notification.close();
  event.waitUntil((async()=>{
    const tabs=await chatTabs();
    return tabs.length?tabs[0].focus():self.clients.openWindow('/');
  })());
});
