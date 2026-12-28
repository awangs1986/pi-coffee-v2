// One active conversation, one absolute snapshot. Never merge an old replay
// into a new attachment or reconstruct running children from transcript text.
const states={running:'运行中',completed:'已完成',failed:'失败',stopped:'已停止'};
const counter=n=>Number.isSafeInteger(n)&&n>=0;
const number=new Intl.NumberFormat('zh-CN');
const pad=value=>String(value).padStart(2,'0');

function modelLabel(row){
  const model=typeof row.model==='string'?row.model.trim():'';
  const effort=typeof row.thinkingLevel==='string'?row.thinkingLevel.trim():'';
  return [model,effort].filter(Boolean).join(' ');
}

function modelOverview(rows,running){
  const visible=running?rows.filter(r=>r.status==='running'):rows;
  if(!visible.length||running>visible.length)return '';
  const models=[...new Set(visible.map(row=>row.model).filter(Boolean))];
  if(!models.length)return '';
  if(models.length>1)return models.join(' · ');
  if(!visible.every(row=>row.model&&row.thinkingLevel))return models[0];
  const levels=[...new Set(visible.map(row=>row.thinkingLevel))];
  return models[0]+' '+levels.join(' / ');
}

function elapsed(row,now){
  const end=row.status==='running'?now:row.endedAt;
  if(!counter(row.startedAt)||!counter(end))return '未上报';
  const seconds=Math.max(0,Math.floor((end-row.startedAt)/1000));
  const hours=Math.floor(seconds/3600);
  return (hours?pad(hours)+':':'')+pad(Math.floor(seconds/60)%60)+':'+pad(seconds%60);
}

export function initSubagentBar(root,scroller){
  const doc=root.ownerDocument;
  const toggle=root.querySelector('#subagent-toggle'),summary=root.querySelector('#subagent-summary');
  const modelSummary=root.querySelector('#subagent-model');
  const action=root.querySelector('#subagent-action'),panel=root.querySelector('#subagent-details');
  const table=panel.querySelector('table'),body=table.tBodies[0],note=panel.querySelector('#subagent-note');
  let sessionId,cursor,offset=0,rows=[],timer;
  const cells=new Map();
  const now=()=>Date.now()+offset;

  function clocks(){
    const at=now();
    for(const row of rows){
      const cell=cells.get(row.id)?.time;
      if(!cell)continue;
      const value=elapsed(row,at);
      if(cell.textContent!==value)cell.textContent=value;
    }
  }
  function timing(){
    const live=!root.hidden&&!panel.hidden&&!doc.hidden&&rows.some(r=>r.status==='running'&&counter(r.startedAt));
    if(live&&!timer)timer=setInterval(clocks,1000);
    if(!live&&timer){clearInterval(timer);timer=undefined;}
    if(live)clocks();
  }
  doc.addEventListener('visibilitychange',timing);

  function renderRows(){
    const keep=new Set(rows.map(r=>r.id));
    const names=new Set(),duplicates=new Set();
    for(const {name} of rows){
      if(names.has(name))duplicates.add(name);
      names.add(name);
    }
    for(const [id,item] of cells)if(!keep.has(id)){item.tr.remove();cells.delete(id);}
    table.hidden=rows.length===0;
    rows.forEach((row,index)=>{
      let item=cells.get(row.id);
      if(!item){
        const tr=doc.createElement('tr');
        const add=field=>{
          const cell=doc.createElement(field==='name'?'th':'td');
          if(field==='name')cell.scope='row';
          cell.dataset.field=field;
          tr.append(cell);
          return cell;
        };
        item={tr,name:add('name'),status:add('status'),model:add('model'),time:add('duration'),tokens:add('tokens')};
        cells.set(row.id,item);
      }
      if(body.rows[index]!==item.tr)body.insertBefore(item.tr,body.rows[index]??null);
      item.tr.dataset.status=row.status;
      const serial=row.id.match(/-(\d+)$/)?.[1]??String(index+1);
      const name=typeof row.name==='string'&&row.name.trim()?
        row.name+(duplicates.has(row.name)?' #'+serial:''):'子代理 '+serial;
      const model=modelLabel(row)||'未上报';
      item.name.textContent=item.name.title=name;
      item.model.textContent=item.model.title=model;
      item.status.textContent=states[row.status];
      item.tokens.textContent=counter(row.tokens)?number.format(row.tokens):'未上报';
    });
    clocks();
  }
  // Keep a reader's scroll position unless already following the latest line.
  function resize(update){
    const pinned=scroller&&scroller.scrollHeight-scroller.scrollTop-scroller.clientHeight<=4;
    update();
    if(pinned)scroller.scrollTop=scroller.scrollHeight;
  }
  function expand(open){
    panel.hidden=!open;
    toggle.setAttribute('aria-expanded',String(open));
    action.textContent=open?'收起':'查看详情';
    if(open)renderRows();
    timing();
  }
  toggle.addEventListener('click',()=>resize(()=>expand(panel.hidden)));
  root.addEventListener('keydown',event=>{
    if(event.key!=='Escape'||panel.hidden)return;
    event.preventDefault();
    event.stopPropagation();
    resize(()=>expand(false));
    toggle.focus({preventScroll:true});
  });

  function paint(count,data,at){
    const seen=new Set();
    rows=Array.isArray(data)?data.slice(0,64).filter(row=>{
      if(!row||typeof row.id!=='string'||!row.id||seen.has(row.id)||!Object.hasOwn(states,row.status))return false;
      seen.add(row.id);
      return true;
    }):[];
    offset=counter(at)?at-Date.now():0;
    const live=rows.filter(r=>r.status==='running').length;
    const running=counter(count)?count:live;
    const empty=!running&&!rows.length;
    resize(()=>{
      root.hidden=empty;
      const models=modelOverview(rows,running);
      modelSummary.hidden=!models;
      if(modelSummary.textContent!==models)modelSummary.textContent=modelSummary.title=models;
      if(empty){
        expand(false);
        body.replaceChildren();cells.clear();summary.textContent=note.textContent='';
        return;
      }
      const counts={running,completed:0,failed:0,stopped:0};
      for(const row of rows)if(row.status!=='running')counts[row.status]++;
      const label=Object.entries(counts).filter(([,n])=>n).map(([status,n])=>n+' 个'+states[status]).join(' · ');
      if(summary.textContent!==label)summary.textContent=label;
      root.dataset.live=String(running>0);
      note.hidden=running<=live;
      note.textContent=note.hidden?'':live?'仅显示前 '+live+' 个运行中的子代理。':'当前 Host 仅上报了数量，暂时没有明细。';
      if(!panel.hidden)renderRows();
      timing();
    });
  }
  function reset(){
    sessionId=undefined;cursor=0;
    paint(0);
  }
  return {
    reset,
    opened(frame){
      if(frame.sessionId!==sessionId)reset();
      sessionId=frame.sessionId;
      cursor=counter(frame.cursor)?frame.cursor:0;
      const state=frame.state??{};
      paint(state.runningSubagents,state.subagents,state.subagentsAt);
    },
    update(frame){
      if(!sessionId||frame.sessionId!==sessionId||!counter(frame.cursor)||frame.cursor<=cursor)return;
      cursor=frame.cursor;
      const event=frame.event;
      paint(event.count,event.subagents,event.subagentsAt);
    },
  };
}
