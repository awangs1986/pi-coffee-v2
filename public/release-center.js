import {maintenanceControls} from './release-rollback.js';
import {renderPluginInventory} from './plugin-inventory.js';

const roles={browser:'页面',web:'Web 网关',host:'Host',scheduler:'调度器'};
const checks={passed:'通过',failed:'失败',skipped:'跳过',unknown:'待核实'};
const eligibility={switchable:'可切换',blocked:'受阻',maintenance:'需要维护',unknown:'待核实'};
const outcomes={signed_off:'已签收',rolled_back:'已回退并核验',partial_rollback:'部分回退',pending:'等待结果',
  aborted:'已取消',review:'待核实',unknown:'待核实'};
const paths={assets:'页面资源',web:'网关',business:'Host 业务',plugin:'插件',executor:'执行者',
  maintenance:'维护',snapshot:'配置快照','new-session':'新会话'};
const reasons={backup_schedule:'定时备份调度待核实',backup_scope:'备份范围不匹配',backup_coverage:'备份保护不完整',
  backup_expired:'备份保护已过期',backup_repository:'备份仓库待核实',backup_changed:'备份证据有变化',
  backup_protection:'备份保护待核实',incompatible_data_format:'数据读写不兼容，需要独立迁移',
  stable_identity:'身份或共享入口变化需要维护',maintenance_required:'需要维护窗口',invalid_ready:'发布证据不匹配',baseline_mismatch:'当前组合已变更',generation_unavailable:'当前代次待核实',
  insufficient_space:'可用空间不足',candidate_unavailable:'候选制品或资格待核实',role_unavailable:'角色控制连接不可用',
  patch_required:'该组件缺少指定的紧急补丁。请登记已验修复包或选择符合要求的退路。',preview_pending:'正在核对已登记的组合'};
const short=value=>value&&value!=='unknown'?value.slice(0,12):'未知';
const version=value=>value&&value!=='unknown'?'v'+value:'未知';
function node(tag,text=''){
  const item=document.createElement(tag);item.textContent=text;return item;
}
function render(output,report,onSelect,onDeploy){
  const heading=(text)=>output.append(node('h3',text));
  const freshness={current:'当前快照',stale:'快照已过期',unknown:'无可信快照'};
  output.replaceChildren(node('strong',report.aligned?(report.mixed?'混合版本':'版本一致'):'运行组合待核实'));
  const timestamp=report.observedAt?new Date(report.observedAt).toLocaleString():'时间未知';
  output.append(node('p',freshness[report.source]+' · '+timestamp+' · 第 '+(report.generation??'未知')+' 代'));
  if(report.remote==='unknown')output.append(node('p','只显示本机登记的版本，远端更新待核实。'));
  const table=node('table'),header=table.createTHead().insertRow();
  for(const text of ['组件','版本','提交','代次'])header.append(node('th',text));
  const body=table.createTBody();
  for(const [key,label] of Object.entries(roles)){
    const role=report.roles[key],row=body.insertRow();
    for(const value of [label,version(role.version),short(role.commit),role.generation??'未知'])row.insertCell().textContent=value;
  }
  output.append(table);
  for(const member of report.members??[]){
    const state=!member.ready?'待核实':member.rolledBack?'已单独回退':'已加载';
    output.append(node('p',[member.id,version(member.version),state,'第 '+member.generation+' 代'].join(' · ')));
  }
  if(report.backup){
    const {source,scheduler,generation,changed}=report.backup;
    const process={active:'调度器运行中',inactive:'调度器已停止',failed:'调度器异常'}[scheduler]??'调度器待核实';
    const qualification=source==='frozen'?'个人备份来源已冻结':source==='eligible'?'个人备份来源已认定':'个人备份来源待核实';
    output.append(node('p',[process,qualification,generation!=null?'数据卷第 '+generation+' 代':null,
      changed?'本次启动已核实换号':null].filter(Boolean).join(' · ')));
    output.append(node('p','请在备份页单独核实最近恢复点。'));
  }
  const {web,tools,executors}=report.draining;
  output.append(node('p','待排空 · Web '+(web??'未知')+' · 工具 '+(tools??'未知')+' · 执行者 '+(executors??'未知')));
  const job=report.maintenance?.progress;
  if(job)output.append(node('p','维护作业 '+job.operationId+' · '+job.phase+' · '+(job.stale?'进度过期':job.outcome??job.reasonCode??'进行中')));
  else if(report.maintenance?.blocked)output.append(node('p','维护状态待核实'));
  heading('最近尝试');
  for(const item of report.attempts){
    output.append(node('p',[item.operationId,outcomes[item.outcome],...item.rolledBackPlugins,
      short(item.commit),'第 '+(item.generation??'未知')+' 代'].join(' · ')));
  }
  if(!report.attempts.length)output.append(node('p','暂无可核实记录。'));
  for(const [title,plans,rollback] of [['候选与验收',report.candidates,false],['回退方案',report.rollbacks,true]]){
    heading(title);
    if(!plans.length)output.append(node('p','暂无已登记方案。'));
    for(const plan of plans){
      const item=node('article');
      item.append(node('b',plan.key+' · '+version(plan.version)+' · '+plan.status+' · '+eligibility[plan.eligibility]));
      item.append(node('p',['提交 '+short(plan.commit),'计划 '+short(plan.planSha256),plan.plugin,
        plan.memberVersion?version(plan.memberVersion):null,...plan.impact.map(p=>paths[p])].filter(Boolean).join(' · ')));
      for(const reason of plan.reasons??[])if(reasons[reason])item.append(node('p',reasons[reason]));
      const details=node('details');
      details.append(node('summary','检查项 '+plan.checks.length));
      for(const check of plan.checks)details.append(node('p',check.name+' · '+checks[check.status]));
      details.open=plan.checks.some(c=>c.status!=='passed');
      item.append(details);
      const pair=plan.webGeneration!=null&&plan.impact.join(',')==='business,web'&&!plan.plugin;
      const publishable=pair?report.pairDeploymentEnabled:plan.impact.length===1&&(plan.plugin?
        report.pluginDeploymentEnabled&&plan.impact[0]==='plugin':
        report.hostDeploymentEnabled&&plan.impact[0]==='business'||report.webDeploymentEnabled&&plan.impact[0]==='web'||report.deploymentEnabled&&plan.impact[0]==='assets');
      if(!rollback&&plan.eligible&&onDeploy&&publishable){
        const review=node('button','查看发布影响');
        review.type='button';review.dataset.deploy=plan.key;
        review.onclick=()=>onDeploy(plan,item);
        item.append(review);
      }
      const reversible=pair?report.pairRollbackEnabled:plan.impact.length===1&&(plan.plugin?
        report.pluginRollbackEnabled&&plan.impact[0]==='plugin':
        report.hostRollbackEnabled&&plan.impact[0]==='business'||report.webRollbackEnabled&&plan.impact[0]==='web'||report.supervisorRollback&&plan.impact[0]==='assets');
      if(rollback&&plan.eligible&&onSelect&&(!report.supervised||reversible)){
        const review=node('button','查看回退影响');
        review.type='button';review.dataset.rollback=plan.key;
        review.onclick=()=>onSelect(plan,item);
        item.append(review);
      }
      output.append(item);
    }
  }
  heading('Host 生效插件');
  const inventory=node('div');
  if(report.plugins)renderPluginInventory(inventory,report.plugins);
  else inventory.textContent='Host 插件清单暂不可用。';
  output.append(inventory);
}
async function read(signal,userScope){
  const response=await fetch('/api/release-center',{cache:'no-store',signal,headers:{'x-coffee-expected-scope':encodeURIComponent(userScope)}});
  if(!response.ok)throw Error('Unavailable');
  return response.json();
}

export function releaseCenterDialog({owner,onOpen,request=read,onRollback,onReceipt,onDeploy,onDeploymentReceipt}){
  const maintenance=maintenanceControls({owner});
  let dialog,controller;
  function close(){
    controller?.abort();controller=undefined;
    dialog?.remove();dialog=undefined;
  }
  async function open(){
    close();onOpen();
    const userScope=owner(),modal=node('dialog'),bar=node('header'),output=node('section');
    dialog=modal;
    modal.className='storage-dialog release-center';
    modal.setAttribute('aria-label','发布中心');
    output.setAttribute('aria-live','polite');
    const refresh=node('button','刷新'),dismiss=node('button','关闭');
    bar.append(node('h2','发布中心'),refresh,dismiss);
    modal.append(bar,output);document.body.append(modal);
    modal.oncancel=dismiss.onclick=close;
    if(modal.showModal)modal.showModal();else modal.setAttribute('open','');
    const load=async()=>{
      if(dialog!==modal||userScope!==owner())return;
      controller?.abort();
      const active=controller=new AbortController(),{signal}=active;
      refresh.disabled=true;output.textContent='正在核对运行版本…';
      try{
        const report=await request(signal,userScope);
        if(signal.aborted)return;
        if(userScope!==owner()||report.userScope!==userScope){close();return;}
        const select=action=>action&&((target,container)=>{
          if(signal.aborted||userScope!==owner())return;
          if(Date.now()-report.observedAt>=300000){void load();return;}
          action({target,container,generation:target.generation??report.generation,userScope,signal,refresh:load});
        });
        render(output,report,select(report.rollbackEnabled&&onRollback),select(onDeploy));
        if(report.supervised&&(report.maintenanceEnabled||report.maintenanceKeys?.length)){
          const section=node('article'),container=node('div');
          section.append(node('h3','Host 核心维护'));
          if(report.maintenanceEnabled)maintenance.onReceipt({container:section,userScope,signal,latest:report.lastMaintenance,supervised:true});
          for(const key of report.maintenanceKeys??[]){
            const preview=node('button','查看维护影响 · '+key);
            preview.type='button';preview.dataset.maintenance=key;
            preview.onclick=()=>maintenance.onMaintenance({key,container,userScope,signal,enabled:report.maintenanceEnabled});
            section.append(preview);
          }
          section.append(container);output.prepend(section);
        }
        if(report.supervised&&onDeploymentReceipt){
          const container=node('div');output.prepend(container);
          onDeploymentReceipt({container,userScope,signal,latest:report.lastDeployment});
        }
        if(report.rollbackEnabled&&onReceipt){
          const container=node('div');output.prepend(container);
          onReceipt({container,userScope,signal,latest:report.lastRollback,supervised:report.supervised});
        }
      }catch{if(!signal.aborted)output.textContent='发布记录暂不可用，请核对权限或稍后刷新。';}
      finally{if(!signal.aborted)refresh.disabled=false;}
    };
    refresh.onclick=load;await load();
  }
  return {open,close};
}
