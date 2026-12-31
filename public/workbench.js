import { t } from './i18n.js';
// Browser-only presentation. All task operations still go through app.js.
import {attentionOf} from './sidebar.js';

const suggestions = [
  ['suggestion.fix','修复一个线上问题','从报错堆栈定位到具体提交','帮我定位以下报错的原因并给出修复方案。','M5 12h14M12 12v9M7 8l-3-3m13 3 3-3M5 13H2m17 0h3M6 18l-3 3m15-3 3 3M9 6V5a3 3 0 0 1 6 0v1M5 14a7 7 0 0 0 14 0v-2a7 7 0 0 0-14 0z'],
  ['suggestion.test','为模块补充测试','覆盖边界条件和异常路径','请为这个模块补充测试，覆盖边界条件和异常路径。','M9 3h6M10 3v7L4 20q0 1 1 1h14q1 0 1-1l-6-10V3M8 14h8'],
  ['suggestion.explain','解释一段陌生代码','梳理调用链与数据流','帮我梳理这段代码的调用链和数据流。','M16 20H4V3h10l5 5v4M14 3v6h5M18 18l4 4M18 15a3.5 3.5 0 1 1-7 0 3.5 3.5 0 0 1 7 0'],
  ['suggestion.review','审查一个 Pull Request','按项目规范逐条给出意见','请按项目规范审查这个 Pull Request，指出问题和相应的文件与行号。','M5 8v8m0-8a2.5 2.5 0 1 1 0-5 2.5 2.5 0 0 1 0 5m0 8a2.5 2.5 0 1 1 0 5 2.5 2.5 0 0 1 0-5m14 0a2.5 2.5 0 1 1 0 5 2.5 2.5 0 0 1 0-5V9q0-4-4-4h-4m3-3-3 3 3 3']
];
const $ = selector => document.querySelector(selector);
function part(tag, text, className) {
  const node=document.createElement(tag);
  node.textContent=text;
  if(className)node.className=className;
  return node;
}

export function welcomeHeading(name) {
  const hour=new Date().getHours();
  const greeting=hour<6?t("greeting.late","夜深了"):hour<11?t("greeting.morning","早上好"):hour<14?t("greeting.noon","中午好"):hour<18?t("greeting.afternoon","下午好"):t("greeting.evening","晚上好");
  const hero=part('div','','hero welcome');
  hero.id='hero';
  const art=part('img','');art.src='/login-coffee-maid-chibi.webp';art.alt='';
  const copy=part('div','','welcome-copy');
  copy.append(part('span',t("welcome.coffee","咖啡煮好了，今天也一起写点好代码吧。"),'coffee-note'),
    part('h1',name?t('greeting.named','{greeting}，{name}',{greeting,name}):greeting),
    part('p',t("welcome.intro","让 PI Coffee 处理编程任务、回答问题，或者协调多个子代理。")),
    part('div','','chips'));
  hero.append(art,copy);
  return hero;
}

export function setupWorkbench({prompt, onFilter, onOpen, applyTheme, closeMenu, runningIcon}) {
  let filter='all';
  const toolbar=$('#session-filters');
  const active=$('#welcome-active');
  const updateLabels = [];
  document.addEventListener('pi-coffee:languagechange',()=>{delete active.dataset.signature; for (const update of updateLabels) update();});
  const suggestionBox=$('#suggestions');
  for(const [key,title,sub,text,path] of suggestions){
    const button=part('button','');button.type='button';button.dataset.suggestion=title;
    const icon=document.createElementNS('http://www.w3.org/2000/svg','svg');
    icon.setAttribute('viewBox','0 0 24 24');icon.setAttribute('aria-hidden','true');
    const drawing=document.createElementNS(icon.namespaceURI,'path');drawing.setAttribute('d',path);icon.append(drawing);
    const label=part('span',''), description=part('small','');
    const update=()=>{label.textContent=t(key+'.title',title);description.textContent=t(key+'.description',sub);};
    update(); updateLabels.push(update);
    button.append(icon,label,description);
    button.onclick=()=>{
      if(prompt.disabled)return;
      if(!prompt.value.includes(text)){
        prompt.value+=(prompt.value?'\n\n':'')+text+'\n';
        prompt.dispatchEvent(new Event('input',{bubbles:true}));
      }
      prompt.focus();
    };
    suggestionBox.append(button);
  }
  toolbar.onclick=event=>{
    const target=event.target.closest('[data-session-filter]');
    if(!target)return;
    filter=target.dataset.sessionFilter;
    onFilter();
  };
  for(const button of document.querySelectorAll('[data-set-theme]')){
    button.onclick=()=>applyTheme(button.dataset.setTheme);
  }
  const settings=$('#settings-dialog');
  $('#preferences').onclick=()=>{
    closeMenu();
    for(const button of settings.querySelectorAll('[data-settings-link]')){
      const source=document.getElementById(button.dataset.settingsLink);
      button.hidden=source.hidden||source.classList.contains('hidden');
      button.disabled=source.disabled;
    }
    settings.showModal();
  };
  settings.addEventListener('keydown',event=>event.stopPropagation());
  for(const button of settings.querySelectorAll('[data-settings-link]')){
    button.onclick=()=>{
      const source=document.getElementById(button.dataset.settingsLink);
      if(source.disabled||source.hidden||source.classList.contains('hidden'))return;
      settings.close();source.click();
    };
  }
  const more=$('#header-more');
  const actions=$('#header-options');
  function close(){more.setAttribute('aria-expanded','false');}
  more.onclick=()=>{
    if(more.getAttribute('aria-expanded')==='true'){close();return;}
    more.setAttribute('aria-expanded','true');
    actions.querySelector('button:not(.hidden):not(:disabled)')?.focus();
  };
  document.addEventListener('click',e=>{if(!e.target.closest('.more-actions')||e.target.closest('#header-options button'))close();});
  document.addEventListener('keydown',e=>{
    if(e.key==='Escape'&&more.getAttribute('aria-expanded')==='true'){e.stopImmediatePropagation();close();more.focus();}
  },true);
  // Keep the original operations and all their disabled/permission states.
  function updateMore(){
    for(const [sourceId,targetId] of [['task-branch','branch-value'],['task-project','project-value']]){
      const value=document.getElementById(sourceId).textContent;
      const target=document.getElementById(targetId);target.textContent=value;target.hidden=!value;
    }
  }
  if(typeof MutationObserver!=='undefined'){
    const observer=new MutationObserver(updateMore);
    for(const id of ['task-branch','task-project'])observer.observe(document.getElementById(id),{childList:true});
  }
  return {
    reset(){
      filter='all';active.replaceChildren();active.hidden=true;close();
      if(settings.open)settings.close();
      for(const item of document.querySelectorAll('[data-category]'))item.setAttribute('aria-pressed',String(item.dataset.category==='sessions'));
    },
    filterSessions(sessions, archived, unread, title, groupName){
      toolbar.hidden=archived;
      if(archived){active.hidden=true;active.replaceChildren();filter='all';return sessions;}
      const sets={all:sessions,running:[],waiting:[],unread:[]};
      for(const row of sessions){
        const status=attentionOf(row);
        if(status==='waiting'||status==='running')sets[status].push(row);
        if(unread(row))sets.unread.push(row);
      }
      for(const button of toolbar.querySelectorAll('button')){
        const key=button.dataset.sessionFilter;
        button.setAttribute('aria-pressed',String(key===filter));
        const count=button.querySelector('span');if(count)count.textContent=String(sets[key].length);
      }
      const rows=[...sets.waiting,...sets.running].slice(0,3);
      const signature=JSON.stringify(rows.map(row=>[row.id,title(row),groupName(row),attentionOf(row)]));
      if(active.dataset.signature!==signature||!active.firstChild){
        active.dataset.signature=signature;
        active.hidden=!rows.length;
        active.replaceChildren(part('h2',t("welcome.inProgress","进行中")));
        const list=part('div','','welcome-list');
        for(const row of rows){
          const waiting=attentionOf(row)==='waiting',group=groupName(row);
          const button=part('button','');button.type='button';
          button.append(waiting?part('span','?','welcome-question'):runningIcon(),
            part('span',title(row)),part('small',(waiting?t("welcome.waiting","等你回答"):t("common.running","运行中"))+(group?' · '+group:'')),part('span','›'));
          button.onclick=()=>onOpen(row.id);list.append(button);
        }
        active.append(list);
      }
      return sets[filter];
    }
  };
}

// These are browser preferences. No account names, task data or credentials are stored.
export function setupPreferences(){
  const key='pi-coffee.workbench.v1';
  const density=$('#message-density'),send=$('#send-shortcut'),fold=$('#collapse-tools'),notify=$('#browser-notify');
  const supported=typeof Notification!=='undefined';
  const allowed=()=>supported&&Notification.permission==='granted';
  let saved;
  try{saved=JSON.parse(localStorage.getItem(key));}catch{/* Default on unavailable storage. */}
  density.value=saved?.density==='compact'?'compact':'cozy';
  send.value=saved?.send==='mod'?'mod':'enter';
  fold.checked=saved?.fold!==false;
  notify.checked=allowed()&&saved?.notify!==false;
  notify.disabled=!supported;
  function apply(){
    document.documentElement.dataset.density=density.value;
    const mod=send.value==='mod';
    for(const tip of document.querySelectorAll('[data-send-label]'))tip.textContent=mod?'Ctrl / ⌘ ↵':'↵';
    for(const tip of document.querySelectorAll('[data-break-label]'))tip.textContent=mod?'↵':'⇧↵';
    $('#send').setAttribute('aria-keyshortcuts',mod?'Control+Enter Meta+Enter':'Enter');
    $('#notify-status').textContent=!supported?t("preferences.noNotifications","此浏览器不支持通知"):Notification.permission==='denied'?t("preferences.notificationsBlocked","浏览器已阻止通知"):t("preferences.notificationEvents","任务完成或需要回答时");
  }
  function save(){
    apply();
    try{localStorage.setItem(key,JSON.stringify({density:density.value,send:send.value,fold:fold.checked,notify:notify.checked}));}
    catch{$('#preference-scope').textContent=t("preferences.storageUnavailable","浏览器存储不可用，更改仅在本页生效。");}
  }
  apply();
  document.addEventListener('pi-coffee:languagechange',apply);
  for(const ctrl of [density,send,fold])ctrl.onchange=save;
  notify.onchange=async()=>{
    if(notify.checked&&!allowed()){
      try{await Notification.requestPermission();}catch{/* Unavailable on some platforms. */}
      notify.checked=allowed();
    }
    save();
  };
  return {
    get collapse(){return fold.checked;},
    get notify(){return notify.checked&&allowed();},
    sends(event){return !event.shiftKey&&(send.value!=='mod'||event.ctrlKey||event.metaKey);}
  };
}

// Search the already rendered task. Never wake another agent or open hidden histories.
export function appendLoadedMatches({list,thread,files,query,category,open,review}){
  const messages=category==='messages';
  const label=messages?t("search.loadedMessages","本对话已加载的消息"):t("search.loadedFiles","本对话已加载的文件和改动");
  list.append(part('li',label,'search-group'));
  function add(text,target,type){
    const start=text.toLowerCase().indexOf(query);
    if(start<0)return;
    const row=part('li','','search-result'),button=part('button','','search-result-open');button.type='button';
    const excerpt=text.slice(Math.max(0,start-22),start+100);
    button.append(part('span',excerpt,'search-result-title'),part('span',type,'search-result-meta'));
    button.onclick=target;row.append(button);list.append(row);
  }
  const jump=node=>()=>{
    if(!node.isConnected||!thread.contains(node))return;
    open();
    for(let ancestor=node.parentElement;ancestor&&ancestor!==thread;ancestor=ancestor.parentElement){
      if(ancestor.tagName==='DETAILS')ancestor.open=true;
    }
    node.scrollIntoView({block:'center'});
    node.tabIndex=-1;node.focus({preventScroll:true});
  };
  if(messages){
    for(const node of thread.querySelectorAll('.msg.user,.msg.assistant')){
      const text=(node.querySelector('.body,.bubble')||node).textContent.trim();
      if(text)add(text,jump(node),node.classList.contains('user')?t("search.me","我"):'Agent');
    }
  }else{
    for(const file of files)add(file.path,()=>{open();review(file.path);},t("workspace.changes","改动"));
    for(const node of thread.querySelectorAll('a[data-workspace-path],a[data-delivery-path],a[data-document-path]')){
      const name=node.dataset.workspacePath||node.dataset.deliveryPath||node.dataset.documentPath;
      if(name)add(name,jump(node),t("search.file","文件"));
    }
  }
  if(!list.querySelector('button'))list.append(part('li',t("search.noLoadedMatch","未找到匹配内容"),'empty-list'));
}
