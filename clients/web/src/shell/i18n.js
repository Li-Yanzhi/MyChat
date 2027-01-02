'use strict';
const MyChatI18n=(()=>{
  const languages={'zh-CN':'中文',en:'English'};
  const key='mychat.language';
  let saved;
  try{saved=localStorage.getItem(key)}
  catch(error){
    if(error.name!=='SecurityError')throw error;
    console.warn('MyChat: language preference storage unavailable',error);
  }
  const preference=Object.hasOwn(languages,saved)?saved:'';
  const requested=navigator.language.toLowerCase();
  const locale=preference||Object.keys(languages).find(tag=>tag.toLowerCase()===requested)
    ||Object.keys(languages).find(tag=>tag.split('-')[0]===requested.split('-')[0])||'zh-CN';
  document.documentElement.lang=locale;
  const messages=new Map();
  function add(language,entries){
    if(language===locale)for(const [source,text] of Object.entries(entries))messages.set(source,text);
  }
  function translate(source,...args){
    const text=messages.get(source)??source;
    return args.length?text.replace(/\{(\d+)\}/g,(token,index)=>args[index]??token):text;
  }
  function selector(){
    const options={'':translate('跟随系统'),...languages};
    return `<select data-language aria-label="${translate('语言')}">${Object.entries(options).map(([value,label])=>
      `<option value="${value}" ${value===preference?'selected':''}>${label}</option>`).join('')}</select>`;
  }
  // Only translate authored markup once, before rendering account or message data.
  function localize(element){
    if(element.matches('script,style,pre,code,svg,noscript'))return;
    for(const name of ['title','aria-label','placeholder','alt']){
      if(element.hasAttribute(name))element.setAttribute(name,translate(element.getAttribute(name)));
    }
    for(const node of element.childNodes){
      if(node.nodeType===Node.ELEMENT_NODE)localize(node);
      else if(node.nodeType===Node.TEXT_NODE){
        const source=node.data.trim();
        if(messages.has(source))node.data=node.data.replace(source,()=>messages.get(source));
      }
    }
  }
  document.addEventListener('DOMContentLoaded',()=>{
    document.title=translate(document.title);
    const description=document.querySelector('meta[name=description]');
    if(description)description.content=translate(description.content);
    for(const root of document.querySelectorAll('[data-i18n-static]'))localize(root);
    for(const slot of document.querySelectorAll('[data-language-picker]'))slot.innerHTML=selector();
  });
  document.addEventListener('change',async event=>{
    const select=event.target;
    if(!select.matches('select[data-language]'))return;
    select.disabled=true;
    try{
      if(MyChatI18n.beforeChange&&!await MyChatI18n.beforeChange()){
        select.value=preference;
        return;
      }
      if(select.value)localStorage.setItem(key,select.value);
      else localStorage.removeItem(key);
      location.reload();
    }catch(error){
      select.value=preference;
      console.error(error);
      alert(translate('无法保存语言设置'));
    }finally{select.disabled=false}
  });
  return {locale,add,translate,selector};
})();
const tr=MyChatI18n.translate;
MyChatI18n.add('en',{'语言':'Language','跟随系统':'System','无法保存语言设置':'Could not save your language preference.'});
