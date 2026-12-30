// Opened on demand for the current Work. No credentials in drafts, storage,
// URLs or action labels. A stale tab cannot edit a replacement connection.
export function initWorkConnections({context,onOpen,onOnce}){
 const get=id=>document.getElementById('work-ssh-'+id);
 const dialog=get('dialog'),list=get('list'),status=get('status'),button=get('btn');
 const form=get('form'),scope=get('scope'),password=get('password'),save=get('save');
 const tests=get('tests'),testForm=get('test-form'),testList=get('test-list');
 const testScope=get('test-scope'),platform=get('test-platform'),target=get('test-target');
 const labels={conversation:'本对话',project:'本项目',account:'本账号所有 Work'};
 const help={
  conversation:'只供本对话的当前工程使用，删除对话时清除。',
  project:'本账号在此项目的所有 Work 均可使用，删除对话后保留。',
  account:'本账号的所有 Work 均可使用，删除对话后保留。',
  once:'仅用于下一条 Work 请求，不保存登录。'
 };
 let view;
 function current(state){
  const live=context();
  return view===state&&dialog.open&&live?.id===state.id&&live.owner===state.owner&&live.epoch===state.epoch;
 }
 function clear(){
  view?.controller.abort();
  view=undefined;
  tests.open=false;
  resetForm();form.hidden=true;save.disabled=true;
  clearList();status.textContent='';
 }
 function clearList(){
  tests.hidden=true;testList.replaceChildren();target.replaceChildren();
  testScope.onchange=platform.onchange=testForm.onsubmit=null;
  for(const input of list.querySelectorAll('input'))input.value='';
  list.replaceChildren();
 }
 function testSettings(state,{connections,scopes,testChoices}){
  tests.hidden=false;
  testForm.hidden=!testChoices?.version;
  if(testForm.hidden){
   testList.textContent=testChoices?.unavailable?'无法读取测试选择，请核对设置后重试。':'当前 Host 不支持按用途选机，请更新后重试。';
   return;
  }
  const name=row=>row.name||row.username+'@'+row.host;
  for(const choice of testChoices.choices){
   const line=document.createElement('div');
   const login=connections.find(row=>row.target===choice.target);
   const label=choice.native?'SSH '+choice.native.host:login?name(login):choice.target==='testing'?'专用测试机':choice.target==='sshme'?'SSHME':
    choice.target?'登录已变更，请重新选择':choice.restored?'已恢复默认':'已清除';
   const scope=choice.job?'临时借用 '+choice.job:labels[choice.scope];
   line.textContent=[scope,choice.platform==='windows'?'Windows':choice.platform==='linux'?'Linux':'全部用途',label].join(' · ');
   testList.append(line);
  }
  if(!testChoices.choices.length)testList.textContent='尚未指定测试机。';
  testForm.reset();
  for(const option of testScope.options)option.disabled=!scopes.includes(option.value);
  const update=()=>{
   target.replaceChildren(new Option('选择已保存的登录',''));
   for(const login of connections){
    if(scopes.indexOf(login.scope)<scopes.indexOf(testScope.value)||
       platform.value==='windows'&&login.platform!=='windows'||platform.value==='linux'&&login.platform==='macos')continue;
    const suffix=platform.value==='linux'&&login.platform==='windows'?' · WSL':'';
    target.add(new Option(name(login)+' · '+labels[login.scope]+suffix,login.target));
   }
   if(testScope.value==='conversation')target.add(new Option('恢复项目或账号默认','restore'));
   target.add(new Option('清除当前范围的选择','clear'));
  };
  testScope.onchange=platform.onchange=update;
  update();
  testForm.onsubmit=event=>{
   event.preventDefault();
   if(!current(state)||!target.value||state.busy)return;
   const action=['restore','clear'].includes(target.value)?target.value:'set';
   const choice={scope:testScope.value,platform:platform.value||undefined,action,...(action==='set'?{target:target.value}:{})};
   void render(state,'select_target',{version:testChoices.version,choice});
  };
 }
 function updateForm(){
  const once=scope.value==='once',key=get('method').value==='key';
  get('name').disabled=once;get('name').required=!once;
  password.disabled=key;password.required=!key;
  if(key)password.value='';
  get('help').textContent=help[scope.value];
  save.textContent=once?'用于下一条请求':'保存连接';
 }
 function resetForm(){
  form.reset();password.value='';updateForm();
 }
 function refresh(){
  button.hidden=!context();
  if(view&&!current(view)){clear();dialog.close();}
 }
 async function request(state,action,params={}){
  if(!current(state))throw Error();
  const response=await fetch('/api/runners',{method:'POST',cache:'no-store',signal:state.controller.signal,
   headers:{'content-type':'application/json','x-coffee-expected-scope':encodeURIComponent(state.owner??'')},
   body:JSON.stringify({action,conversationId:state.id,...params})});
  if(!current(state))throw Error();
  const reply=await response.json();
  if(!response.ok&&!(response.status===409&&reply.error==='connection_cleanup_pending'))throw Error();
  return reply;
 }
 async function render(state,action,params){
  if(state.busy||!current(state))return;
  state.busy=true;
  clearList();password.value='';save.disabled=true;form.hidden=true;
  status.textContent=action?'正在更新…':'正在读取…';
  try{
   if(action)await request(state,action,{...params,editToken:state.editToken});
   const settings=await request(state,'connection_settings');
   const {connections,cleanup=[],editToken,scopes}=settings;
   if(!current(state))return;
   if(!editToken||!scopes?.includes('conversation'))throw Error();
   state.editToken=editToken;
   for(const option of scope.options)
    option.disabled=option.value==='once'?!onOnce:!scopes.includes(option.value);
   resetForm();save.disabled=false;form.hidden=false;
   testSettings(state,settings);
   status.textContent=connections.length||cleanup.length?'':'还没有可用的 SSH 连接。';
   for(const {scope,target} of cleanup){
    const item=document.createElement('div'),details=document.createElement('span'),retry=document.createElement('button');
    item.className='runner-row';
    details.textContent=labels[scope]+' · 旧登录已停用，凭据清理未完成。';
    retry.type='button';retry.className='btn small';retry.textContent='重试清理';
    retry.onclick=()=>void render(state,'forget_connection',{scope,target});
    item.append(details,retry);list.append(item);
   }
   for(const {host,port,username,platform,target,scope,name,hasPassword} of connections){
    const item=document.createElement('div'),info=document.createElement('div'),title=document.createElement('strong');
    const details=document.createElement('span');
    const field=document.createElement('input'),actions=document.createElement('div');
    const change=document.createElement('button'),forget=document.createElement('button');
    item.className='runner-row';actions.className='runner-actions';
    title.textContent=(name?name+' · ':'')+username+'@'+host+':'+port+' · '+platform;
    details.textContent=labels[scope]+' · '+(hasPassword?'已保存密码':'使用 SSH 密钥');
    field.type='password';field.autocomplete='new-password';field.placeholder='新密码';field.maxLength=4096;
    field.setAttribute('aria-label',title.textContent+' 新密码');
    change.type=forget.type='button';change.className=forget.className='btn small';
    change.dataset.change='';forget.dataset.forget='';
    change.textContent='更新密码';forget.textContent='移除';
    change.onclick=()=>{
     if(!field.value){field.focus();return;}
     const password=field.value;field.value='';
     void render(state,'change_connection',{scope,target,password});
    };
    forget.onclick=()=>{
     field.value='';
     if(current(state)&&confirm('从'+labels[scope]+'移除 '+title.textContent+' 的连接和登录凭据？'))
      void render(state,'forget_connection',{scope,target});
    };
    info.append(title,details,field);actions.append(change,forget);item.append(info,actions);list.append(item);
   }
  }catch{
   if(current(state))status.textContent=action?'未能确认更新结果。请重新打开核对，操作不会自动重试。':'无法读取当前对话的 SSH 连接。';
  }finally{state.busy=false;}
 }
 scope.onchange=get('method').onchange=updateForm;
 form.onsubmit=event=>{
  event.preventDefault();
  if(!view||!current(view)||view.busy||save.disabled||form.hidden)return;
  const login={host:get('host').value.trim(),username:get('username').value.trim(),port:Number(get('port').value),
   platform:get('platform').value,...(password.disabled?{keyOnly:true}:{password:password.value})};
  password.value='';
  if(scope.value==='once'){
   if(onOnce?.(login))dialog.close();
   else status.textContent='无法添加本次登录，请核对当前对话和待发送内容。';
   return;
  }
  void render(view,'add_connection',{scope:scope.value,connection:{...login,name:get('name').value.trim()}});
 };
 button.onclick=()=>{
  const scope=context();if(!scope)return;
  clear();onOpen();dialog.showModal();
  view={...scope,controller:new AbortController()};
  void render(view);
 };
 get('close').onclick=()=>dialog.close();
 dialog.addEventListener('close',clear);
 return refresh;
}
