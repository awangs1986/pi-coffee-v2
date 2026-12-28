/** One confirmed native objective shared by the strip, slash picker and dialog. */
const labels={active:'进行中',paused:'已暂停',blocked:'遇到阻碍',usageLimited:'用量受限',budgetLimited:'预算已用尽',complete:'已完成'};
const number=value=>typeof value==='number'&&Number.isSafeInteger(value)&&value>=0;
const tokens=value=>value>=1000?`${(value/1000).toFixed(value<10000?1:0)}K`:String(value);
const nextAction=goal=>goal?.status==='active'?'pause':['paused','blocked','usageLimited'].includes(goal?.status)?'resume':null;

export function goalSummary(goal){
 if(!goal)return '当前没有设置目标。输入 /goal 目标内容 即可设置。';
 return [`目标：${goal.objective}`,`状态：${labels[goal.status]}`,
  number(goal.tokensUsed)?`已用 Token：${goal.tokensUsed}`:null,
  number(goal.tokenBudget)?`Token 预算：${goal.tokenBudget}`:null,
  '\n修改目标可输入 /goal edit 新目标'].filter(Boolean).join('\n');
}

export function initGoalControls({root,send,requestId,details}){
 const status=root.querySelector('#goal-state'),objective=root.querySelector('#goal-objective'),usage=root.querySelector('#goal-usage');
 const more=root.querySelector('#goal-details');
 let session=null,goal,revision=0,pending=null,online=false,available=false,confirmed=false,notice='';
 const views=new Set(),menus=new Set();
 const retireMenus=()=>{for(const dispose of menus)dispose();};
 const finish=()=>{if(pending)clearTimeout(pending.timer);pending=null;};
 const disabled=()=>!session||!online||!available||Boolean(pending);
 function accept(value){
  if(value!==null&&(!value||typeof value.objective!=='string'||value.objective.length>4000||!Object.hasOwn(labels,value.status)))throw Error('目标状态不可用');
  goal=value;confirmed=true;notice='';
 }
 function render(){
  root.hidden=!session||(goal===null&&confirmed&&!notice)||(goal===null&&!online);
  status.textContent=confirmed&&goal?labels[goal.status]:notice||'同步中';
  root.dataset.status=confirmed&&goal?goal.status:'unknown';
  objective.textContent=goal?.objective||'';objective.title=goal?.objective||'';
  usage.textContent=confirmed&&goal&&number(goal.tokensUsed)&&number(goal.tokenBudget)?`${tokens(goal.tokensUsed)} / ${tokens(goal.tokenBudget)} Token`:confirmed&&goal&&number(goal.timeUsedSeconds)?`已用 ${Math.floor(goal.timeUsedSeconds/60)}分${goal.timeUsedSeconds%60}秒`:'';
  more.disabled=disabled();more.hidden=!goal;
  for(const draw of views)draw();
 }
 function unknown(message){
  confirmed=false;notice=message;render();
 }
 function request(args,command){
  // An explicit slash command may supersede the automatic opening read,
  // never another user action. Reads cannot be replayed as mutations.
  if(pending?.automatic&&command)finish();
  if(disabled())return false;
  const request=requestId('goal'),item={request,id:session,revision,command,automatic:!args&&!command&&!notice};
  pending=item;
  item.timer=setTimeout(()=>{
   if(pending!==item)return;
   finish();unknown('状态未确认，请刷新');command?.error(notice);
  },command?30000:15000);
  if(!send({v:1,type:'agent_command',requestId:request,name:'goal',args})){
   finish();unknown('未连接，请刷新');return false;
  }
  render();return true;
 }
 function bind(toggle,clear,retry,{body,onSent}={}){
  const draw=()=>{
   const action=nextAction(goal);
   toggle.hidden=!confirmed||!action;
   toggle.dataset.goalAction=action||'';
   toggle.textContent=action==='pause'?'暂停':'继续';
   toggle.title=action==='pause'?'暂停持续目标，由 Codex 控制当前轮次的停止时机':'继续推进当前目标';
   clear.hidden=!confirmed||!goal;
   clear.dataset.goalAction='clear';
   clear.title='取消当前持续目标，保留对话记录';
   retry.hidden=confirmed||!notice;
   for(const button of [toggle,clear,retry])button.disabled=disabled()||button.hidden;
   if(body)body.textContent=confirmed?goalSummary(goal):notice||'正在同步目标…';
  };
  const act=args=>{
   if(!views.has(draw)||!confirmed||!goal||!args||args!=='clear'&&args!==nextAction(goal))return;
   if(request(args))onSent?.();
  };
  toggle.onclick=()=>act(toggle.dataset.goalAction);
  clear.onclick=()=>act('clear');
  retry.onclick=()=>{if(views.has(draw)&&!confirmed&&notice)request('');};
  views.add(draw);draw();
  return ()=>{views.delete(draw);toggle.onclick=clear.onclick=retry.onclick=null;};
 }
 bind(root.querySelector('#goal-toggle'),root.querySelector('#goal-clear'),root.querySelector('#goal-refresh'));
 more.onclick=()=>{if(goal&&!disabled())details();};
 return {
  owns:id=>Boolean(session&&session===id),
  command:(args,callbacks)=>request(args,callbacks),
  mount(container,options={}){
   const button=(label,kind)=>{
    const node=root.ownerDocument.createElement('button');
    node.type='button';node.textContent=label;node.className=(options.body?'btn':'context-action')+' '+kind;
    container.append(node);return node;
   };
   const unbind=bind(button('','goal-switch'),button('取消目标','goal-clear'),button('刷新','goal-refresh'),options);
   const dispose=()=>{
    if(!menus.delete(dispose))return;
    unbind();
    if(options.body)options.body.textContent='';
    container.querySelectorAll('.goal-switch,.goal-clear,.goal-refresh').forEach(node=>node.remove());
   };
   menus.add(dispose);
   return dispose;
  },
  reset(){finish();retireMenus();session=null;goal=undefined;revision++;online=false;available=false;confirmed=false;notice='';render();},
  opened(id){finish();if(session!==id)retireMenus();session=id;goal=undefined;revision++;online=true;available=true;confirmed=false;notice='';request('');},
  availability(value){if(available!==value){available=value;render();}},
  connection(value){online=value;if(!value){finish();unknown('连接断开，状态待同步');}else render();},
  event(event){
   if(!session||!['goal_updated','goal_unavailable'].includes(event.type))return;
   revision++;
   if(pending?.automatic)finish();
   if(event.type==='goal_unavailable'){unknown('目标状态不可用，请刷新');return;}
   try{accept(event.goal);render();}catch{unknown('目标状态不可用，请刷新');}
  },
  receive(frame){
   if(!pending||pending.request!==frame.requestId)return false;
   const item=pending;finish();
   if(item.id!==session)return true;
   if(frame.type==='error'||frame.sessionId!==session||frame.name!=='goal'){
    unknown('操作未确认，请刷新');item.command?.error(frame.message||notice);return true;
   }
   if(item.revision===revision){
    try{accept(JSON.parse(frame.text).goal);}catch{unknown('目标状态不可用，请刷新');}
   }
   render();
   if(confirmed)item.command?.done();
   else item.command?.error(notice);
   return true;
  },
 };
}
