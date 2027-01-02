'use strict';
// Fragments are only visible to the browser, not the server routing the home page.
if(location.pathname==='/'&&/^#(friend|group|chat)=/.test(location.hash)){
  location.replace('/login'+location.hash);
}
for(const el of document.querySelectorAll('[data-icon]')){
  el.innerHTML=icon(el.dataset.icon);
}
const packages=document.querySelector('#packages');
if(packages&&!document.body.dataset.webOnly)packages.innerHTML=downloads();
