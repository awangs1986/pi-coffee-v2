const stateText={
  healthy:'正常',stale:'样本已过期',unknown:'未知',unreachable:'失联',unavailable:'不可用',
  available:'可用',login_required:'需要登录',not_configured:'未配置',warning:'告警',waiting:'等待首次成功',
  running:'运行中',retrying:'等待重试',selected:'已选用',override:'本地覆盖',conditional:'有条件可用',
  emergency:'降级停用',disabled:'未启用',missing:'未安装',incompatible:'不兼容',
};
const stamp=at=>at?new Date(at).toLocaleString():'时间未知';
const text=state=>stateText[state]||'未知';
const element=(tag,value='')=>{const node=document.createElement(tag);node.textContent=value;return node;};
function line(output,name,state,details){
  const row=element('div');
  row.append(element('strong',name),element('span',text(state)),element('small',details));
  row.dataset.state=state;
  output.append(row);
}

function render(output,data){
  output.replaceChildren();
  line(output,'Web',data.web.state,'Web 响应 · '+stamp(data.web.observedAt));
  line(output,'Host',data.host.state,'Host 观测 · '+stamp(data.host.observedAt)+(data.host.maintenance?' · 维护中，暂停写入':''));
  output.append(element('h3','会话与 CLI'));
  output.append(element('p',(data.host.session==='attached'?'当前账号有已连接会话':'会话可用性未知')+' · 模型调用未验证'));
  if(!data.engines?.length)output.append(element('p','尚无本账号的 CLI 就绪记录。'));
  for(const engine of data.engines??[])line(output,engine.id,engine.state,'最近的就绪检查 · '+stamp(engine.checkedAt));
  const plugins=element('details');
  plugins.append(element('summary','插件状态 · Host 清单 · '+stamp(data.pluginsAt)));
  if(!data.plugins?.length)plugins.append(element('p','插件清单暂不可用。'));
  for(const item of data.plugins??[])line(plugins,item.id,item.state,'选用版本 '+(item.effectiveVersion??'未知'));
  output.append(plugins);
  if(!data.backups)return;
  output.append(element('h3','备份'));
  for(const [id,label,source] of [['native','原生快照','本账号计划作业'],['disk','磁盘','磁盘监测'],['gitea','Gitea','Gitea 监测']]){
    const item=data.backups[id];
    const qualification=id==='native'&&item.frozen!==undefined?
      ' · '+(item.frozen?'新快照已冻结':'来源已确认')+' · '+stamp(item.qualificationAt):'';
    line(output,label,item.frozen?'warning':item.state,source+' · '+stamp(item.observedAt)+
      ' · 最近成功 '+(item.lastBackupAt?stamp(item.lastBackupAt):'未核实')+qualification);
  }
  output.append(element('p','最近成功时间来自作业回执。恢复点可用性仍需单独验证。'));
}
async function read(path,signal){
  const response=await fetch(path,{cache:'no-store',signal});
  if(!response.ok)throw Error('Health unavailable');
  return response.json();
}
function renderPressure(output,summary){
  const details=element('details');
  details.append(element('summary','历史读取 · Host 进程 · '+stamp(summary.observedAt)));
  details.append(element('p','读取中 '+summary.active+' / '+summary.limit+' · 排队 '+summary.waiting+
    ' · 合并 '+summary.shared+' · 缓存命中 '+summary.cached));
  details.append(element('p','慢读取 '+summary.slowRead+' · 排队超时 '+summary.queueTimeout+' · 容量拒绝 '+summary.capacity));
  for(const [name,row] of [['等待',summary.waitMs],['读取',summary.readMs]]){
    if(row?.samples)details.append(element('p',name+'耗时（毫秒） · P50 '+row.p50+' · P95 '+row.p95+' · 最大 '+row.max));
  }
  output.append(details);
}

export function serviceHealthDialog({owner,onOpen,request=read}){
  let dialog,pending;
  function close(){
    pending?.abort();pending=null;
    dialog?.remove();dialog=null;
  }
  async function open(){
    close();onOpen();
    const user=owner(),modal=element('dialog');
    modal.className='service-health';
    modal.setAttribute('aria-label','服务健康');
    const header=element('header'),refresh=element('button','刷新'),done=element('button','关闭');
    header.append(element('h2','服务健康'),refresh,done);
    const output=element('section');
    output.setAttribute('aria-live','polite');
    modal.append(header,output);document.body.append(modal);
    dialog=modal;done.onclick=close;modal.oncancel=close;
    if(modal.showModal)modal.showModal();else modal.setAttribute('open','');
    async function load(){
      pending?.abort();
      const controller=new AbortController();
      pending=controller;
      const current=()=>dialog===modal&&owner()===user&&pending===controller;
      const signal=AbortSignal.any([controller.signal,AbortSignal.timeout(9000)]);
      refresh.disabled=true;output.textContent='正在读取已有的服务记录…';
      try{
        const data=await request('/api/service-health',signal);
        if(!current())return;
        if(data.userScope!==user){close();return;}
        render(output,data);
        if(data.historyOperator&&data.host.state==='healthy'){
          try{
            const pressure=await request('/api/history-pressure',signal);
            if(!current())return;
            if(pressure.userScope!==user){close();return;}
            renderPressure(output,pressure);
          }catch{if(current())output.append(element('p','历史读取统计暂不可用。'));}
        }
      }catch{if(current())output.textContent='无法读取 Web 状态，服务健康情况尚未确认。';}
      finally{if(current())refresh.disabled=false;}
    }
    refresh.onclick=load;
    await load();
  }
  return {open,close};
}
