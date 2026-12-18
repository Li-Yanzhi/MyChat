'use strict';
async function chatTabs(){
  const tabs=await self.clients.matchAll({type:'window',includeUncontrolled:true});
  return tabs.filter(tab=>{
    const path=new URL(tab.url).pathname;
    return path==='/'||path==='/index.html';
  });
}
self.addEventListener('push',event=>event.waitUntil((async()=>{
  const tabs=await chatTabs();
  if(!tabs.some(t=>t.focused))await self.registration.showNotification('MyChat',{body:'你有新消息，打开查看',tag:'mychat-inbox'});
})()));
self.addEventListener('notificationclick',event=>{
  event.notification.close();
  event.waitUntil((async()=>{
    const tabs=await chatTabs();
    return tabs.length?tabs[0].focus():self.clients.openWindow('/');
  })());
});
