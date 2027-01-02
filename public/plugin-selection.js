// Use a new selection only after both the authenticated Web and actual Host
// have observed the same private policy. Never infer success from a POST.
export function renderPluginSelection(container,inventory,current,renderInventory){
 const policy=inventory.policy;
 container.replaceChildren();
 if(!policy)return;
 const message=document.createElement('p');
 message.className='runner-help';
 message.setAttribute('role','status');
 const controls=document.createElement('div');
 controls.className='runner-form-foot';
 container.append(message,controls);
 const buttons=[];
 for(const [plugin,flag,label] of [['runner.inspect','inspect','目标检查'],['desktop-runner','desktop','桌面助手']]){
  const row=inventory.plugins.find(value=>value.id===plugin);
  if(!row||!['selected','disabled'].includes(row.state))continue;
  const enabled=!policy[flag];
  const button=document.createElement('button');
  button.className='btn small';button.type='button';
  button.textContent=(enabled?'允许':'停用')+label;
  button.addEventListener('click',async()=>{
   if(!current()||button.disabled)return;
   const text=button.textContent+'？影响此 Host 所有账号的 Coffee Tools。停用会阻止新调用，已有调用按原版本收尾。重新允许后从下一轮开始使用，设备授权保持原状。';
   if(!window.confirm(text)||!current())return;
   for(const item of buttons)item.disabled=true;
   message.textContent='正在核对生效状态…';
   try{
    const response=await fetch('/api/plugins/selection',{method:'POST',headers:{'content-type':'application/json',
     'x-coffee-expected-scope':encodeURIComponent(inventory.userScope)},
     body:JSON.stringify({expected:policy.generation,instance:policy.instance,confirmed:true,plugin,enabled}),signal:AbortSignal.timeout(6000)});
    if(!response.ok){
      const detail=await response.json().catch(()=>null);
      if(current()&&detail?.error==='desktop_stop_unconfirmed'){
       message.textContent='桌面控制停止或显示会话归还尚未确认。请核对原任务回执，勿重复操作。';return;
      }
      throw Error();
    }
    const read=await fetch('/api/plugins',{cache:'no-store',signal:AbortSignal.timeout(6000)});
    const fresh=await read.json();
    if(!current())return;
    if(!read.ok||fresh.userScope!==inventory.userScope||fresh.policy?.instance!==policy.instance||
       fresh.policy.generation!==policy.generation+1||fresh.policy[flag]!==enabled)throw Error();
    renderInventory(fresh);
    renderPluginSelection(container,fresh,current,renderInventory);
    const state=fresh.plugins.find(value=>value.id===plugin)?.state;
    container.querySelector('p').textContent=state===(enabled?'selected':'disabled')?'已更新，下轮生效。':'开关已更新，插件当前不可用。';
   }catch{
    if(current())message.textContent='未确认更改，请重新打开插件页核对。不会自动重试。';
   }
  });
  buttons.push(button);controls.append(button);
 }
}
