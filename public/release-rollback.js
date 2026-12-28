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

function releaseControls({owner,request},action){
  const deploy=action==='deploy',title=deploy?'发布':'回退';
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
    async function read(id,input){
      const index=++serial;
      if(!current()||!id)return;
      status.textContent=(input?'正在提交 ':'正在核对 ')+id;
      try{
        const result=await request(id,input,signal,userScope);
        if(index!==serial||!current())return;
        if(result.userScope!==userScope||result.operationId!==id||!Object.hasOwn(labels,result.state))throw Error();
        status.textContent=[deploy&&result.state==='blocked'?'发布受阻，请重新预览':labels[result.state],id,result.generation!=null?'第 '+result.generation+' 代':'',
          result.version?'v'+result.version:'',result.plugin,result.memberVersion?'v'+result.memberVersion:'',result.commit?.slice(0,12)].filter(Boolean).join(' · ');
        if(final.has(result.state)&&prior(userScope)===id)save(userScope,null);
      }catch(error){
        if(index!==serial||!current())return;
        if(error.refused){
          if(prior(userScope)===id)save(userScope,null);
          status.textContent='提交被拒绝。请刷新发布中心，核对权限、计划与运行代次。';
        }else status.textContent='结果待核实，请仅查询原操作号 '+id;
      }
    }
    panel={signal,submit(input){
      if(!current())return;
      const existing=prior(userScope);
      const id=existing||input.operationId;
      if(!existing)save(userScope,id);
      number.value=id;
      void read(id,existing?undefined:input);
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
    const submit=button('确认提交'+title,action+'Confirm',()=>{
      if(submit.disabled||signal.aborted||panel?.signal!==signal||owner()!==userScope)return;
      submit.disabled=true;
      panel.submit({operationId:randomId(),confirmed:true,generation,
        ...(target.webGeneration!=null?{webGeneration:target.webGeneration}:{}),key:target.key,plugin:target.plugin??null,
        version:target.version,commit:target.commit,planSha256:target.planSha256});
      box.remove();
    });
    box.append(impact,button('取消',action+'Cancel',()=>box.remove()),submit);container.append(box);
  }
  return deploy?{onDeploy:onRollback,onDeploymentReceipt:onReceipt}:{onRollback,onReceipt};
}
