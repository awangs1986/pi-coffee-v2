import {randomId} from './ids.js';

const labels={
  published:'发布已核验',submitted:'已提交，等待私有控制端审批',unconfirmed:'结果待核实，仅查询原操作号',
  blocked:'回退被拒绝，未切换',cancelled:'回退已取消',review:'需人工核实运行组合',
  rolled_back:'整组回退已核验',partial_rollback:'部分回退已核验',
};
const final=new Set(['published','blocked','cancelled','review','rolled_back','partial_rollback']);
async function send(endpoint,id,input,signal,userScope){
  const response=await fetch(endpoint+(input?'':'?operationId='+encodeURIComponent(id)),{
    cache:'no-store',signal:AbortSignal.any([signal,AbortSignal.timeout(8000)]),
    headers:{'x-coffee-expected-scope':encodeURIComponent(userScope),...(input?{'content-type':'application/json'}:{})},
    ...(input?{method:'POST',body:JSON.stringify(input)}:{}),
  });
  if(!response.ok)throw Object.assign(Error('Rollback receipt unavailable'),{
    refused:Boolean(input)&&[400,403,409].includes(response.status),
    invisible:!input&&response.status===404&&!response.redirected&&
      (await response.json())?.error===endpoint.split('/').at(-1)+'_unavailable',
  });
  return response.json();
}
function button(name,key,onclick){
  const item=document.createElement('button');
  item.dataset[key]='';item.textContent=name;item.type='button';item.onclick=onclick;return item;
}

// Keep only an opaque operation id per browser account, never a replayable
// POST. Refreshes and lost responses can issue only GET for that operation.
export function rollbackControls(options){return releaseControls(options,'rollback');}
export function deploymentControls(options){return releaseControls(options,'deploy');}

export function maintenanceControls(options){return releaseControls(options,'maintenance');}

function releaseControls({owner,request},action){
  const deploy=action==='deploy',maintenance=action==='maintenance',title=maintenance?'维护':deploy?'发布':'回退';
  request??=send.bind(null,'/api/release-center/'+action);
  const cache=new Map();
  const key=user=>'coffee-'+action+':'+user;
  let persistent=deploy;
  const store=()=>persistent?localStorage:sessionStorage;
  function prior(user){
    try{return cache.get(user)??store().getItem(key(user));}catch{return cache.get(user);}
  }
  function save(user,id){
    if(id)cache.set(user,id);else cache.delete(user);
    try{if(id)store().setItem(key(user),id);else store().removeItem(key(user));}catch{/* memory only */}
  }
  let panel;
  function onReceipt({container,userScope,signal,latest,supervised}){
    persistent=deploy||supervised===true;
    const current=()=>!signal.aborted&&owner()===userScope;
    const heading=document.createElement('h3'),number=document.createElement('input'),status=document.createElement('p');
    heading.textContent=title+'回执';number.setAttribute('aria-label',title+'操作号');
    number.placeholder='按操作号查询';number.maxLength=36;number.value=prior(userScope)??latest??'';
    let serial=0;
    async function read(id,input,planned){
      const index=++serial;
      if(!current()||!id)return;
      status.textContent=(input?'正在提交 ':'正在核对 ')+id;
      try{
        const result=await request(id,input,signal,userScope);
        if(index!==serial||!current())return;
        if(result.userScope!==userScope||result.operationId!==id||!Object.hasOwn(labels,result.state))throw Error();
        if(planned&&['published','rolled_back','partial_rollback'].includes(result.state)&&
          (result.state!==(deploy?'published':'rolled_back')||result.commit!==planned.commit||result.plugin||
           result.generation!==planned.generation+1||!(/^[a-f0-9]{64}$/.test(result.memberDigest))))throw Error();
        if(planned&&!final.has(result.state)&&!prior(userScope))save(userScope,id);
        const maintenanceState=maintenance&&({blocked:'维护受阻',submitted:'已提交维护，按原号查询',published:'维护已核验'})[result.state];
        status.textContent=[maintenanceState||(deploy&&result.state==='blocked'?'发布受阻，请重新预览':labels[result.state]),id,
          maintenance&&result.forceAuthorized===true?'已授权主动中断':maintenance&&result.mode==='ordinary'?'等待排空':null,
          maintenance&&result.cancelMs!=null?'取消 '+result.cancelMs+' ms':null,
          maintenance&&result.exitMs!=null?'退出 '+result.exitMs+' ms':null,
          maintenance&&result.cancelStatus==='reconciled'?'已按原号核对取消回执':null,
          maintenance&&result.continuity==='verified'?'已核对原任务和队列':null,
          maintenance&&result.rollback==='succeeded'?'程序已回退':null,
          maintenance&&result.reason,maintenance&&result.work?'活动 '+result.work.busy+' · 保留队列 '+result.work.held:null,
          maintenance&&result.waitMs!=null?'等待 '+result.waitMs+' ms':null,
          maintenance&&result.downtimeMs!=null?'停机 '+result.downtimeMs+' ms':null,
          maintenance&&result.healthMs!=null?'核验 '+result.healthMs+' ms':null,
          maintenance&&result.rollbackMs!=null?'回退 '+result.rollbackMs+' ms':null,
          result.generation!=null?'第 '+result.generation+' 代':'',
          result.version?'v'+result.version:'',result.plugin,result.memberVersion?'v'+result.memberVersion:'',result.commit?.slice(0,12),
          result.channel==='cli'?'CLI':result.channel==='web'?'Web':'',
          result.memberDigest?'部件 '+result.memberDigest.slice(0,12):'',
          result.originalOperationId?'原发布 '+result.originalOperationId:''].filter(Boolean).join(' · ');
        if(maintenance&&result.state==='submitted'&&result.forceAvailable===true&&!result.forceAuthorized&&
           /^[a-f0-9]{64}$/.test(result.fingerprint)){
          const escalate=button('确认主动中断本次范围内的受管 CLI','maintenanceForce',()=>{
            if(escalate.disabled||!current()||index!==serial||number.value.trim()!==id)return;
            const pending=prior(userScope);
            if(pending&&pending!==id)return;
            escalate.disabled=true;
            save(userScope,id);
            void read(id,{action:'force',operationId:id,fingerprint:result.fingerprint,confirmed:true});
          });
          status.append(' · 本次影响 '+(result.work?.scopes??'待核实')+' 个范围，保留队列，未完成的回答会中断。',escalate);
        }
        if(final.has(result.state)&&prior(userScope)===id)save(userScope,null);
      }catch(error){
        if(index!==serial||!current())return;
        // A hidden receipt and an unused id both return 404. Never retry a
        // command on that basis. A first submission needs a separate decision.
        if(planned&&error.invisible&&!prior(userScope)){
          status.textContent='没有可见回执。仅当已确认该暂存作业从未提交时，才可首次提交。'+id+' ';
          const first=button('确认首次提交'+title,action+'First',()=>{
            if(first.disabled||!current()||index!==serial||number.value.trim()!==id||prior(userScope))return;
            first.disabled=true;
            panel.submit(planned);
          });
          status.append(first);
          return;
        }
        if(error.refused){
          if(maintenance&&input?.action==='force'){
            status.textContent='中断授权被拒绝，请按原操作号核对 '+id;
            return;
          }
          if(prior(userScope)===id)save(userScope,null);
          status.textContent='提交被拒绝。请刷新发布中心，核对权限、计划与运行代次。';
        }else status.textContent='结果待核实，请仅查询原操作号 '+id;
      }
    }
    panel={signal,submit(input,planned=false){
      if(!current())return;
      const existing=prior(userScope);
      const id=existing||input.operationId;
      number.value=id;
      if(existing)void read(id);
      else if(planned)void read(id,undefined,input);
      else {save(userScope,id);void read(id,input);}
      status.scrollIntoView?.({block:'nearest'});
    }};
    container.append(heading,number,button('查询结果',action+'Lookup',()=>void read(number.value.trim())),status);
    if(number.value)void read(number.value);
  }
  function onRollback({target,container,generation,userScope,signal}){
    if(signal.aborted||panel?.signal!==signal||owner()!==userScope||!target.eligible)return;
    if(container.querySelector('[data-'+action+'-confirm]'))return;
    const box=document.createElement('div'),impact=document.createElement('p');
    impact.textContent=target.webGeneration!=null?
      '确认'+title+' Host 第 '+generation+' 代和 Web 第 '+target.webGeneration+' 代至 v'+target.version+'？两端都核验通过才能签收。':
      target.impact?.[0]==='business'?
      '确认'+title+' Host 业务至 v'+target.version+'？原请求沿用旧实现，核心和原生任务继续运行。':
      target.impact?.[0]==='web'?
      '确认'+title+' Web 业务至 v'+target.version+'？原连接和有效登录保持，新请求使用切换后的规则。':
      !deploy&&target.plugin&&target.memberVersion?
      '确认单独回退 '+target.plugin+' 至 v'+target.memberVersion+'？保留其他组件和当前权限。':
      deploy&&target.plugin?
      '确认从第 '+generation+' 代单独升级 '+target.plugin+'？已开始的调用仍由旧版完成，保留当前权限。':
      deploy?('确认从第 '+generation+' 代发布 v'+target.version+' · '+target.commit.slice(0,12)+'？新页面会使用新资源，已打开的页面仍可用。'):'确认从第 '+generation+' 代回退'+(target.plugin?'插件 '+target.plugin:'整组')+
      '？目标组合 v'+target.version+' · '+target.commit.slice(0,12)+'。提交后等待独立审批和核验。';
    box.append(impact);
    let planned;
    if(persistent&&!target.plugin&&target.webGeneration==null&&target.impact?.length===1&&target.impact[0]==='assets'){
      const label=document.createElement('label');
      label.textContent='暂存作业的'+title+'操作号（可选）';
      planned=document.createElement('input');
      planned.dataset[action+'PlannedId']='';
      planned.placeholder='留空新建，填写后先查原号';
      planned.autocomplete='off';
      label.append(planned);box.append(label);
    }
    const submit=button('确认提交'+title,action+'Confirm',()=>{
      if(submit.disabled||signal.aborted||panel?.signal!==signal||owner()!==userScope)return;
      const id=planned?.value;
      if(id&&!/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(id)){
        planned.setCustomValidity('请填写小写 UUID v4 操作号或留空。');
        planned.reportValidity();
        return;
      }
      submit.disabled=true;
      panel.submit({operationId:id||randomId(),confirmed:true,generation,
        ...(target.webGeneration!=null?{webGeneration:target.webGeneration}:{}),key:target.key,plugin:target.plugin??null,
        version:target.version,commit:target.commit,planSha256:target.planSha256},Boolean(id));
      box.remove();
    });
    if(planned)planned.oninput=()=>{
      planned.setCustomValidity('');
      submit.textContent=planned.value?'核对暂存作业':'确认提交'+title;
    };
    box.append(button('取消',action+'Cancel',()=>box.remove()),submit);container.append(box);
  }
  async function onMaintenance({key,container,userScope,signal,enabled}){
    const current=()=>!signal.aborted&&owner()===userScope&&(!enabled||panel?.signal===signal);
    if(!current())return;
    const box=document.createElement('div'),impact=document.createElement('p');
    box.append(impact);container.replaceChildren(box);impact.textContent='正在核对维护计划…';
    try{
      const response=await fetch('/api/release-center/maintenance?key='+encodeURIComponent(key),{
        signal,cache:'no-store',headers:{'x-coffee-expected-scope':encodeURIComponent(userScope)}});
      if(!response.ok)throw Error();
      const {preview:p,userScope:scope}=await response.json();
      if(!current()||!container.contains(box))return;
      if(scope!==userScope||p.key!==key||p.mode!=='ordinary'||p.expiresAt<=Date.now())throw Error();
      const description=force=>['Host '+key+' → '+p.target.slice(0,12),
        force?'仅主动中断本次范围内的受管 CLI，保留队列，未完成的回答会中断':'等待排空，不主动取消任务',
        '范围 '+p.scopeCount+' · 受管实例 '+(p.managed??'待核实')+' · 活动任务 '+p.busy+' · 保留队列 '+p.held,
        '等待上限 '+Math.ceil(p.waitingLimitMs/1000)+' 秒，重启期间 Host 暂不可用',
        p.rollback?'失败时按授权和兼容性回退程序':'未授权自动回退',
        '预览有效至 '+new Date(p.expiresAt).toLocaleTimeString(),
        p.reason==='pending_queue'?'还有 '+p.pending+' 条待投递指令，请先处理队列再重新预览':p.reason].filter(Boolean).join(' · ');
      impact.textContent=description(false);
      box.append(button('取消','maintenanceCancel',()=>box.remove()));
      if(!enabled||p.pending>0||p.reason&&p.reason!=='active_tasks')return;
      const choice=document.createElement('select');
      if(p.forceAvailable===true){
        choice.dataset.maintenanceMode='';
        choice.setAttribute('aria-label','维护方式');
        for(const [value,label] of [['ordinary','等待排空'],['force','主动中断']]){
          const option=document.createElement('option');
          option.value=value;option.textContent=label;choice.append(option);
        }
        choice.value='ordinary';
        box.append(choice);
      }
      const interrupt=()=>p.forceAvailable===true&&choice.value==='force';
      const submit=button('确认等待排空并维护','maintenanceConfirm',()=>{
        if(submit.disabled||!current()||!container.contains(box))return;
        submit.disabled=true;
        if(p.expiresAt<=Date.now()){impact.textContent='预览已过期，请重新核对。';return;}
        panel.submit({operationId:randomId(),confirmed:true,key,...(interrupt()?{mode:'force'}:{}),planSha256:p.planSha256,fingerprint:p.fingerprint,expiresAt:p.expiresAt});
        box.remove();
      });
      choice.onchange=()=>{
        impact.textContent=description(interrupt());
        submit.textContent=interrupt()?'确认主动中断并维护':'确认等待排空并维护';
      };
      box.append(submit);
    }catch{if(current())impact.textContent='维护预览暂不可用，请刷新后核对权限和已登记方案。';}
  }
  if(maintenance)return {onMaintenance,onReceipt};
  return deploy?{onDeploy:onRollback,onDeploymentReceipt:onReceipt}:{onRollback,onReceipt};
}
