// A response obtained for one checkout can never authorize an operation on another.
export function repositoryRequest(context,request) {
  const {id,user,epoch,revision}=context();
  function current(){
    const next=context();
    return id===next.id && epoch===next.epoch && user===next.user && revision===next.revision;
  }
  function check(){if(!id||!current())throw new Error('任务或仓库已切换，请重新打开');}
  return {
    current,
    async call(data,options){
      check();
      const result=await request({...data,id,expectedRevision:revision},options);
      check();
      return result;
    }
  };
}

const statusNames={synced:'已同步',unpublished:'未发布',ahead:'待推送',behind:'远端较新',diverged:'已分叉',unknown:'同步状态未知',branch_mismatch:'分支不匹配',local:'本地'};
function status(item){return [item.dirty?'未提交改动':'',statusNames[item.state]||'同步状态未知'].filter(Boolean).join(' · ');}
function name(project){
  if(project?.webUrl)try{
    const parts=new URL(project.webUrl).pathname.split('/').filter(Boolean);
    if(parts.length>=2)return parts.slice(-2).join('/');
  }catch{/* fall back to the registered name */}
  return project?.name||'仓库不可用';
}
function forge(project){return project?.forge==='github'?'GitHub':'Gitea';}
function account(project){return [forge(project),project?.githubAccountLogin].filter(Boolean).join(' · ');}
function remote(project){
  for(const value of [project?.webUrl,project?.repoUrl]){
    if(!value)continue;
    try{
      const url=new URL(value);
      if(/^https?:$/.test(url.protocol)&&!url.username&&!url.password&&!url.search&&!url.hash)return url.href;
    }catch{/* never expose credentials or protocol handlers */}
  }
  return null;
}
function text(tag,classes,content){
  const node=document.createElement(tag);
  if(classes)node.className=classes;
  if(content)node.textContent=content;
  return node;
}
function button(title,action,run,classes=''){
  const node=text('button',classes,title);
  node.type='button';node.dataset.repoAction=action;
  node.addEventListener('click',run);
  return node;
}
function row(title,action,run,meta){
  const node=button('',action,run,'repo-row');
  const label=text('span','',title);node.append(label);
  if(meta)label.append(text('small','',meta));
  return node;
}

export function initTaskRepositories({context,request,dialogs,confirm,refresh,pick,copy,diff,toast,busy}){
  const $=id=>document.getElementById('task-repositories'+(id?'-'+id:''));
  const trigger=$('trigger'),modal=$(''),body=$('body'),title=$('title'),back=$('back'),notice=$('notice');
  let selection=null,snapshot=null,reading=0,mutating=null;
  const project=id=>context().projects.find(p=>p.id===id);
  const active=()=>snapshot.items.find(item=>item.key===snapshot.activeKey);
  function sameSelection(owner){
    const {task,epoch,user,enabled}=context();
    return Boolean(owner&&enabled&&owner.id===task?.id&&user===owner.user&&epoch===owner.epoch);
  }
  function current(owner){
    return owner===selection&&sameSelection(owner)&&owner.revision===(context().task.repositoryRevision??0);
  }
  function resetOwner(){
    close();mutating=null;
  }
  function close(){
    if(!selection)return;
    reading++;selection=null;snapshot=null;
    trigger.setAttribute('aria-expanded','false');
    dialogs.hide(modal);body.replaceChildren();
  }
  function tell(message=''){notice.hidden=!message;notice.textContent=message;}
  function sync(){
    trigger.classList.toggle('hidden',!context().enabled);
    if(!selection)return;
    if(!current(selection)){close();return;}
    if(!mutating&&snapshot){
      const reason=context().blocked;
      for(const node of body.querySelectorAll('[data-mutation]'))node.disabled=Boolean(reason);
      if(reason||notice.dataset.blocked)tell(reason);
      notice.dataset.blocked=reason?'yes':'';
    }
  }
  function mutation(node){
    node.dataset.mutation='';node.disabled=mutating||Boolean(context().blocked);
    return node;
  }
  function page(label,subpage=false){
    reading++;title.textContent=label;back.classList.toggle('hidden',!subpage);
    body.replaceChildren();body.scrollTop=0;
    tell(context().blocked);notice.dataset.blocked=context().blocked?'yes':'';
  }
  const copyAction=(label,action,value)=>button(label,action,async()=>toast(await copy(value)?'已复制'+label.replace('复制',''):'复制失败，请手动复制'));
  function home(){
    if(!current(selection)||!snapshot)return;
    page('任务仓库');
    const item=active(),p=project(item.projectId),url=remote(p);
    const main=text('div','repo-main'),head=text('div','repo-head',account(p));
    head.append(text('span','repo-badge','主仓库'));
    main.append(head,text('strong','',name(p)),text('div','repo-summary',item.branch+' · '+status(item)));
    if(item.cwd){
      const details=text('details','repo-path');
      details.append(text('summary','','工作目录'),text('code','',item.cwd));
      main.append(details);
    }
    const buttons=text('div','repo-buttons');main.append(buttons);
    main.append(text('small','repo-observed','同步状态依据最近一次获取的远端记录。'));
    if(url){
      const link=text('a','','打开远端 ↗');link.href=url;link.target='_blank';link.rel='noopener noreferrer';
      buttons.append(link,copyAction('复制地址','copy-url',url));
    }
    if(item.cwd)buttons.append(copyAction('复制路径','copy-path',item.cwd));
    buttons.append(button('查看改动','diff',()=>{if(current(selection)){close();diff();}}));
    body.append(main,
      mutation(row('切换主仓库','switch',()=>projects('switch'))),
      mutation(row('添加协作仓库','add',()=>projects('add'))),
      mutation(row('切换工作分支','branch',()=>void branches(),'当前基线 · '+item.baseBranch)));
    const recent=snapshot.items.filter(i=>i.key!==item.key).sort((a,b)=>(b.lastUsedAt||'').localeCompare(a.lastUsedAt||''));
    if(!recent.length)return;
    body.append(text('div','repo-heading','最近使用的工作区'),text('p','repo-hint','切为主仓库后，可查看分支改动和创建 PR。'));
    for(const other of recent){
      const related=project(other.projectId),group=text('div','repo-recent');
      const choose=mutation(row(name(related),'activate',()=>void change({operation:'switch',key:other.key},related,other.baseBranch),
        [account(related),other.baseBranch,status(other)].join(' · ')));
      choose.dataset.checkout=other.key;choose.title=other.branch+'\n'+other.cwd;
      group.append(choose);
      if(other.cwd){
        const path=copyAction('复制路径','copy-path',other.cwd);path.classList.add('repo-copy');
        path.title=other.cwd;path.setAttribute('aria-label','复制 '+name(related)+' 的工作目录');group.append(path);
      }
      body.append(group);
    }
  }
  function searchable(placeholder){
    const input=text('input');input.type='search';input.placeholder=placeholder;input.setAttribute('aria-label',placeholder);
    const list=text('div'),empty=text('p','repo-hint','没有匹配项');
    body.append(input,list,empty);input.focus();
    function filter(){
      const query=input.value.trim().toLowerCase();let count=0;
      for(const node of list.children){
        node.hidden=!node.textContent.toLowerCase().includes(query);
        if(!node.hidden)count++;
      }
      empty.hidden=count!==0;
    }
    input.addEventListener('input',filter);
    input.addEventListener('keydown',event=>{
      if(event.isComposing)return;
      const first=list.querySelector('button:not([hidden]):not(:disabled)');
      if(event.key==='ArrowDown')first?.focus();
      if(event.key==='Enter'){event.preventDefault();first?.click();}
    });
    return {list,filter};
  }
  function projects(operation){
    const owner=selection;
    if(!current(owner))return;
    const adding=operation==='add';
    page(adding?'添加协作仓库':'切换主仓库',true);
    body.append(text('p','repo-hint',adding?'为当前任务准备独立目录，主仓库保持不变。':'新仓库从默认分支开始，已有仓库回到上次使用的工作区。'));
    const options=text('div','repo-buttons');
    for(const key of ['gitea','github'])if(context().forges[key]){
      const open=mutation(button('从 '+forge({forge:key})+' 选择','pick',()=>pick(key,id=>{
        if(current(owner))choose(id);
      })));
      open.dataset.forgePicker=key;options.append(open);
    }
    body.append(options);
    const {list,filter}=searchable('搜索已有项目');
    function linked(id){return snapshot.items.filter(i=>i.projectId===id).sort((a,b)=>(b.lastUsedAt||'').localeCompare(a.lastUsedAt||''))[0];}
    function choose(id){
      const p=project(id),existing=linked(id);
      if(!p)return tell('项目列表已变更，请重新打开');
      if((adding&&existing)||active().projectId===id)return tell('当前任务已包含此仓库');
      void change(existing?{operation,key:existing.key}:{operation,projectId:id},p,existing?.baseBranch||p.branch);
    }
    for(const p of context().projects){
      if(p.id===active().projectId||(adding&&linked(p.id)))continue;
      const node=mutation(row(name(p),'choose',()=>choose(p.id),[account(p),linked(p.id)?.baseBranch||p.branch].filter(Boolean).join(' · ')));
      node.dataset.projectId=p.id;list.append(node);
    }
    filter();
  }
  async function branches(){
    const owner=selection;
    if(!current(owner))return;
    page('切换工作分支',true);
    const generation=reading,source=active(),p=project(source.projectId);
    body.append(text('p','repo-hint','选择远端分支作为基线，已使用的分支将恢复原工作区。'));
    const loading=text('p','repo-hint','读取远端分支…');body.append(loading);
    let names=[];
    try{names=await request({action:'branches',projectId:p.id});}
    catch(e){if(generation===reading&&current(owner))tell('读取远端分支失败，可切回已保留的工作区。'+e.message);}
    if(generation!==reading||!current(owner))return;
    loading.remove();
    const slots=snapshot.items.filter(item=>item.projectId===p.id);
    const {list,filter}=searchable('搜索分支');
    for(const branch of new Set([...slots.map(i=>i.baseBranch),...names])){
      const slot=slots.find(i=>i.baseBranch===branch),same=branch===source.baseBranch;
      const node=row(branch,'select-branch',()=>void change(slot?{operation:'switch',key:slot.key}:{operation:'branch',branch},p,branch),
        same?'当前基线':slot?'已有工作区 · '+status(slot):'创建独立任务分支');
      if(same)node.disabled=true;else mutation(node);
      node.dataset.branch=branch;list.append(node);
    }
    filter();
  }
  async function change(params,p,base){
    const owner=selection;
    if(!current(owner)||mutating)return;
    if(context().blocked){tell(context().blocked);return;}
    const source=active(),adding=params.operation==='add',label=name(p)+(base?' · '+base:'');
    const accepted=await confirm({
      title:adding?'添加协作仓库':params.operation==='branch'?'切换工作分支':'切换主仓库',
      text:adding?label+'\n将在当前任务中准备独立目录，不会提交或推送。':[
        name(project(source.projectId))+' · '+source.branch+' · '+status(source),
        '切换到 '+label,
        '原目录及未提交、未推送的改动全部保留。后续消息、分支改动和 PR 使用目标工作区。'
      ].join('\n'),okLabel:adding?'添加仓库':'确认切换'
    });
    if(!accepted||!current(owner)||mutating)return;
    if(context().blocked){sync();return;}
    mutating=owner;busy(owner.id);close();
    const abort=new AbortController(),timeout=setTimeout(()=>abort.abort(),130000);
    try{
      await request({action:'task_repository_change',id:owner.id,expectedRevision:owner.revision,...params},{signal:abort.signal});
      if(sameSelection(owner))toast(adding?'已添加协作仓库 '+label:'已切换至 '+label);
    }catch(e){
      if(sameSelection(owner))toast(abort.signal.aborted?'未收到仓库变更回执，正在重新核对。':e.message);
    }finally{
      clearTimeout(timeout);
      // A stale tab or stalled workspace listing cannot keep the composer locked.
      if(mutating===owner){
        mutating=null;busy(null);
        if(owner.user===context().user)await refresh(owner.id);
      }
    }
  }
  async function open(){
    const {task,epoch,user,enabled}=context();if(!enabled)return;
    if(mutating){toast('请等待仓库操作完成');return;}
    const owner=selection={id:task.id,user,epoch,revision:task.repositoryRevision??0};
    const rect=trigger.getBoundingClientRect();
    modal.style.setProperty('--anchor-x',Math.max(12,Math.min(rect.left-120,window.innerWidth-388))+'px');
    modal.style.setProperty('--anchor-y',Math.max(12,window.innerHeight-rect.top+6)+'px');
    trigger.setAttribute('aria-expanded','true');
    page('任务仓库');dialogs.show(modal,close,$('close'));
    body.append(text('p','repo-hint','正在读取仓库状态…'));
    try{
      const view=await request({action:'task_repositories',id:owner.id});
      if(!current(owner))return;
      if(view.revision!==owner.revision){close();await refresh(owner.id);toast('仓库已变更，请重新打开');return;}
      if(!view.items?.some(i=>i.key===view.activeKey))throw Error('未找到主仓库');
      snapshot=view;home();
    }catch(e){if(current(owner)){body.replaceChildren();tell(e.message);}}
  }
  trigger.addEventListener('click',()=>void open());
  back.addEventListener('click',home);
  $('close').addEventListener('click',close);
  modal.addEventListener('click',event=>{if(event.target===modal)close();});
  return {close,sync,resetOwner};
}
