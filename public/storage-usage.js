const labels={task:'任务资料',repository:'仓库',workspace:'工作区',attachments:'附件',artifacts:'制品',cache:'缓存'};
const problems={links:'软链接',unreadable:'无法读取',unsafe:'路径异常',unknown:'归属未知',changed:'统计时变化',limited:'达到扫描上限'};
const element=(tag,text='')=>{const node=document.createElement(tag);node.textContent=text;return node;};
function bytes(size){
  const units=['B','KiB','MiB','GiB','TiB','PiB'];
  let scale=0;
  while(size>=1024&&scale<units.length-1){scale++;size/=1024;}
  return Number(size.toFixed(1))+' '+units[scale];
}
function render(output,report){
  const {total,issues}=report;
  output.replaceChildren(element('strong',bytes(total.allocatedBytes)+' 已分配'),
    element('p',bytes(total.logicalBytes)+' 逻辑大小 · '+total.files+' 个文件 · '+total.sharedFiles+' 个硬链接文件'),
    element('p',(report.complete?'统计完成':'部分统计')+' · '+new Date(report.measuredAt).toLocaleString()));
  if(!report.complete)output.append(element('p',Object.entries(issues).filter(([,n])=>n>0).map(([key,n])=>problems[key]+' '+n).join(' · ')));
  output.append(element('small','统计已登记的任务文件和显示缓存。硬链接的分配空间只计一次。'));
  for(const task of report.tasks){
    const section=element('details');
    const used=task.rows.reduce((sum,row)=>sum+row.allocatedBytes,0);
    section.append(element('summary',task.id+' · '+bytes(used)));
    const table=element('table'),head=table.createTHead().insertRow();
    for(const name of ['项目','逻辑大小','已分配'])head.append(element('th',name));
    const body=table.createTBody();
    for(const item of task.rows){
      const name=item.kind==='repository'?item.name+' · '+item.branch+' · '+(item.active?'当前检出':'停用检出'):labels[item.kind];
      const line=body.insertRow();
      for(const cell of [name,bytes(item.logicalBytes),bytes(item.allocatedBytes)])line.insertCell().textContent=cell;
    }
    section.append(table);
    output.append(section);
  }
  if(!report.tasks.length)output.append(element('p','本次没有可统计的任务。'));
}

const reasons={
  duplicate:'内容重复，保留一份',source:'保留工作区、仓库和任务记录',input:'保留原始附件',
  cache:'缓存尚未证明可重建',shared:'存在硬链接',keep:'保留唯一副本或对照副本',
  unsettled:'任务未归档或尚未确认静默',unknown:'证据不足或文件有变化',
};
function selector(label,values,selected){
  const select=element('select');
  select.setAttribute('aria-label',label);
  for(const [value,text] of Object.entries(values)){
    const option=element('option',text);option.value=value;select.append(option);
  }
  select.value=selected;
  return select;
}
function renderPreview(output,report,filters){
  const age=selector('文件时间',{0:'全部时间',7:'至少 7 天',30:'至少 30 天',90:'至少 90 天'},filters.age);
  const category=selector('文件类别',{all:'全部类别',...labels},filters.category);
  const summary=element('h3'),body=element('section');
  output.replaceChildren(element('p',(report.complete?'统计完成':'部分统计')+' · '+new Date(report.measuredAt).toLocaleString()),
    element('p','只比较已归档且确认静默的任务中，至少七天未修改的独立制品。此处仅供预览，所有文件都会保留。'),
    age,category,summary,body);
  const update=()=>{
    filters.age=age.value;filters.category=category.value;
    const items=report.preview.filter(row=>row.ageDays>=Number(age.value)&&(category.value==='all'||category.value===row.kind));
    const candidates=items.filter(row=>row.reason==='duplicate');
    summary.textContent='预计可释放 '+bytes(candidates.reduce((sum,row)=>sum+row.allocatedBytes,0));
    body.replaceChildren();
    if(!items.length)body.append(element('p','没有符合筛选条件的文件。'));
    let count=0;
    const more=element('button','显示更多');
    const display=()=>{
      more.remove();
      for(const row of items.slice(count,count+100)){
        const entry=element('p',row.id+' · '+labels[row.kind]+' · '+row.files+' 个文件 · '+bytes(row.allocatedBytes));
        entry.append(element('br'),element('small',reasons[row.reason]));
        body.append(entry);
      }
      count+=100;
      if(items.length>count)body.append(more);
    };
    more.onclick=display;
    display();
  };
  age.onchange=category.onchange=update;
  update();
}
async function read(signal,preview){
  const response=await fetch(preview?'/api/storage/preview':'/api/storage',{cache:'no-store',signal});
  if(!response.ok)throw Error('Storage unavailable');
  return response.json();
}
export function storageDialog({owner,onOpen,request=read,recheck=owner}){
  let dialog,controller;
  function hideBackground(){if(document.hidden)close();}
  function close(){
    document.removeEventListener('visibilitychange',hideBackground);
    window.removeEventListener('pagehide',close);
    controller?.abort();dialog?.remove();controller=null;dialog=null;
  }
  async function open(){
    close();onOpen();
    const user=owner(),modal=element('dialog');
    dialog=modal;
    modal.className='storage-dialog';
    modal.setAttribute('aria-label','存储占用');
    const toolbar=element('header'),refresh=element('button','刷新'),done=element('button','关闭');
    const toggle=element('button','清理预览'),filters={age:'30',category:'all'};
    let preview=false;
    toolbar.append(element('h2','存储占用'),toggle,refresh,done);
    const output=element('section');
    output.setAttribute('aria-live','polite');
    modal.append(toolbar,output);
    document.body.append(modal);
    document.addEventListener('visibilitychange',hideBackground);
    window.addEventListener('pagehide',close);
    done.onclick=close;
    modal.oncancel=close;
    if(modal.showModal)modal.showModal();else modal.setAttribute('open','');
    const load=async()=>{
      const active=new AbortController();
      controller?.abort();controller=active;
      output.textContent='正在统计当前账号…';
      refresh.disabled=true;
      try{
        const report=await request(active.signal,preview);
        if(controller!==active)return;
        if(owner()!==user||!Object.hasOwn(report,'userScope')||report.userScope!==user){close();return;}
        // A different tab can replace the shared cookie after this request
        // left the browser, before the local account state has caught up.
        const live=await recheck(active.signal);
        if(controller!==active)return;
        if(live!==user||owner()!==user){close();return;}
        if(preview)renderPreview(output,report,filters);
        else render(output,report);
      }catch{
        if(controller===active)output.textContent='暂时无法统计。请在工作区加载后重试。';
      }finally{if(controller===active)refresh.disabled=false;}
    };
    toggle.onclick=()=>{preview=!preview;toggle.textContent=preview?'返回统计':'清理预览';void load();};
    refresh.onclick=load;
    await load();
  }
  return {open,close};
}
