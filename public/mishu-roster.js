import {randomId} from './ids.js';
import {wechatPanel} from './mishu-wechat.js';

export function mishuSecretaryIcon() {
  const svg = document.createElementNS('http://www.w3.org/2000/svg','svg');
  svg.setAttribute('viewBox','0 0 20 20');
  svg.setAttribute('width','20');
  svg.setAttribute('height','20');
  svg.setAttribute('role','img');
  svg.setAttribute('aria-label','MISHU 秘书');
  svg.setAttribute('shape-rendering','crispEdges');
  svg.innerHTML = `
    <path fill="#744630" d="M8 0h4v1h1v3h2v1h1v2h1v7h-3v2H6v-2H3V7h1V5h1V4h2V1h1z"/>
    <path fill="#e4a167" d="M7 3h6v1H7z"/>
    <path fill="#ffdab0" d="M5 9h3V8h2V6h1v2h2v1h2v4h-2v2H7v-2H5z"/>
    <path fill="#35221f" d="M7 10h1v2H7zm5 0h1v2h-1z"/>
    <path fill="#b45c49" d="M9 13h2v1H9z"/>
    <path fill="#4b7891" d="M5 16h10v1h2v3H3v-3h2z"/>
    <path fill="#fff" d="M7 15h6v2h-2v2H9v-2H7z"/>`;
  return svg;
}

export function mishuEyeIcon(watched = false) {
  const svg = document.createElementNS('http://www.w3.org/2000/svg','svg');
  svg.setAttribute('viewBox','0 0 20 20');
  svg.setAttribute('width','20');
  svg.setAttribute('height','20');
  svg.setAttribute('role','img');
  const label = watched ? 'MISHU 持续关注' : 'MISHU 按需关注';
  svg.setAttribute('aria-label',label);
  svg.setAttribute('shape-rendering','crispEdges');
  svg.innerHTML = `<title>${label}</title>
    <path fill="${watched ? '#000000' : '#85888d'}" fill-rule="evenodd" d="M6 4h8v2h3v2h2v4h-2v2h-3v2H6v-2H3v-2H1V8h2V6h3zM6 6v2H4v4h2v2h8v-2h2V8h-2V6zM8 8h4v4H8z"/>`;
  return svg;
}

// The menu creates a Chat. The command nominates the current window only
// when the account has no secretary yet. Both edit one confirmed roster.
export function initMishuRoster({overlay, dialogs, scope, request, onRead, onSaved}) {
  const body = overlay.querySelector('.mishu-setup-body');
  const projects = overlay.querySelector('.mishu-projects');
  const wechat = overlay.querySelector('.mishu-wechat');
  const status = overlay.querySelector('[role="status"]');
  const cancel = overlay.querySelector('#mishu-roster-cancel');
  const save = overlay.querySelector('#mishu-roster-save');
  const pending = overlay.querySelector('#mishu-pending-notes');
  const modal = document.querySelector('#mishu-task-choice');
  const later = modal.querySelector('#mishu-decide-later');
  const keep = modal.querySelector('#mishu-keep-notes');
  const erase = modal.querySelector('#mishu-erase-notes');
  let choiceController;
  const pages = overlay.querySelector('.mishu-pages');
  const previous = pages.querySelector('#mishu-previous');
  const next = pages.querySelector('#mishu-next');
  let page = 0;
  let controller, roster, fromId, owner;

  function showPage(index) {
    page = index;
    const count = Math.ceil(body.childElementCount / 10);
    pages.hidden = count < 2;
    previous.disabled = index === 0;
    next.disabled = index + 1 >= count;
    pages.querySelector('span').textContent = (index + 1) + ' / ' + count;
    for (const [i,row] of [...body.children].entries()) row.hidden = Math.floor(i / 10) !== page;
    body.scrollTop = 0;
  }
  previous.addEventListener('click', () => showPage(page - 1));
  next.addEventListener('click', () => showPage(page + 1));

  function close() {
    closeChoice();
    pending.hidden = true;
    controller?.abort();
    controller = null;
    roster = null;
    fromId = undefined;
    pages.hidden = true;
    save.disabled = true;
    cancel.disabled = false;
    dialogs.hide(overlay);
    body.replaceChildren();
    projects?.replaceChildren();
    if (projects) projects.hidden=true;
    wechat?.replaceChildren();
    status.textContent = '';
  }
  cancel.addEventListener('click', close);

  const selection = () => [...body.querySelectorAll('input:checked')].map(input => input.value);
  // A late status lookup belongs to the page that opened the roster.
  const call = (input, signal) => request(input, AbortSignal.any([signal, AbortSignal.timeout(20000)]), owner);
  async function commit(submission, signal) {
    try {
      return await call(submission, signal);
    } catch (error) {
      if (signal.aborted || (error.status >= 400 && error.status < 500)) throw error;
      // A missing acknowledgement never authorizes a second write. Read the
      // receipt and the current roster together so a newer edit wins.
      const current = await call({action:'openRoster', operationId:submission.operationId}, signal);
      if (current.committedRevision === current.revision &&
          (submission.action === 'memoryChoice' || current.revision > submission.expectedRevision)) return current;
      throw Error('无法确认保存结果，请重新打开 MISHU 核对名单。');
    }
  }

  function closeChoice() {
    if (!choiceController) return;
    choiceController.abort();
    choiceController = undefined;
    dialogs.hide(modal);
    modal.querySelector('.mishu-removed-task').textContent = '';
  }
  later.onclick = closeChoice;
  pending.onclick = () => {if (roster && !cancel.disabled) showChoice(roster);};

  function showChoice(snapshot) {
    const item = snapshot.memoryChoices?.[0];
    if (!item) return closeChoice();
    choiceController ??= new AbortController();
    const {signal} = choiceController;
    const info = modal.querySelector('[role="status"]');
    const time = new Date(item.removedAt).toLocaleString('zh-CN');
    modal.querySelector('.mishu-removed-task').textContent = item.title + '\n' + item.targetId + '\n' + time + ' 取消关注';
    const removing = item.state === 'deleting';
    info.textContent = removing ? '已禁止读取，记忆文件待清理。请稍后重新打开核对。' :
      '这次取消关注已停止监督和汇报。保留后，只有再次关注原对话，才能按需回忆。删除会永久移除此时的任务记忆文件，原对话和已收到的消息不受影响。';
    keep.disabled = removing;
    erase.disabled = false;
    erase.textContent = removing ? '重试清理' : '删除记忆';
    later.disabled = false;
    const choose = async choice => {
      if (later.disabled) return;
      later.disabled = keep.disabled = erase.disabled = true;
      info.textContent = '正在保存选择…';
      try {
        const result = await commit({action:'memoryChoice', operationId:randomId(), choice,
          choiceId:item.choiceId, secretaryId:snapshot.secretaryId, expectedRevision:snapshot.revision}, signal);
        if (signal.aborted) return;
        if (result.secretaryId !== snapshot.secretaryId || !Array.isArray(result.memoryChoices)) throw Error();
        if (roster) {
          roster.memoryChoices = result.memoryChoices;
          pending.hidden = !roster.memoryChoices.length;
        }
        showChoice(result);
      } catch {
        if (signal.aborted) return;
        info.textContent = '未能确认处理结果。请重新打开 MISHU 核对，名单变更仍然有效。';
        later.disabled = false;
      }
    };
    keep.onclick = () => choose('keep');
    erase.onclick = () => choose('delete');
    dialogs.show(modal, () => {if (!later.disabled) closeChoice();}, later);
  }
  function updateSelection() {
    const count = selection().length;
    save.disabled = !roster || (!roster.secretaryId && !count && !roster.projects);
    const hint = fromId && !roster.secretaryId ? '确定后，当前对话将成为置顶秘书 MISHU。' :
      '勾选后，MISHU 可在你询问时查阅进展。';
    status.textContent = !roster.candidates.length ? (roster.projects && !roster.secretaryId ?
      '确定后即可登记目标，无须先选择对话。' : '暂无可关注的对话。') :
      '已选 ' + count + ' / 10。' + hint + (count === 10 ? '如需更换，请先取消一项。' : '');
  }
  body.addEventListener('change', event => {
    if (event.target.checked && selection().length > 10) event.target.checked = false;
    updateSelection();
  });
  save.addEventListener('click', async () => {
    if (!roster || save.disabled) return;
    const {signal} = controller;
    const submission = {
      action:'commitRoster', operationId:randomId(), fromId,
      expectedRevision:roster.revision, rosterToken:roster.rosterToken, selectedIds:selection()
    };
    save.disabled = cancel.disabled = true;
    for (const input of body.querySelectorAll('input')) input.disabled = true;
    status.textContent = '正在保存…';
    try {
      const result = await commit(submission, signal);
      if (signal.aborted) return;
      if (result.schemaVersion !== 1 || !result.secretaryId) throw Error('未能确认名单，请重新打开核对。');
      const attached = Boolean(submission.fromId && !roster.secretaryId);
      const removed = roster.selectedIds.some(id => !result.selectedIds.includes(id));
      close();
      onSaved(result, attached);
      if (removed) showChoice(result);
    } catch (error) {
      if (signal.aborted) return;
      status.textContent = error.status === 409 ? '名单或对话已变化，请关闭后重新选择。' : error.message;
      cancel.disabled = false;
    }
  });

  async function open(origin) {
    if (controller) return;
    owner = scope?.();
    fromId = origin;
    controller = new AbortController();
    const {signal} = controller;
    status.textContent = '正在读取对话…';
    dialogs.show(overlay, () => { if (!cancel.disabled) close(); }, cancel);
    try {
      const data = await call({action:'openRoster', fromId}, signal);
      if (signal.aborted) return;
      if (data.schemaVersion !== 1 || typeof data.rosterToken !== 'string' || !data.rosterToken) {
        throw Error('无法确认对话绑定，请更新 Coffee 后重新选择。');
      }
      roster = data;
      pending.hidden = !roster.memoryChoices?.length;
      onRead(roster);
      if (projects && roster.projects && roster.secretaryId) {
        projects.hidden=false;
        projectPanel(projects,roster,call,signal);
      }
      if (roster.secretaryId && wechat) wechatPanel(wechat,call,roster.secretaryId,signal);
      for (const task of roster.candidates) {
        const row = document.createElement('div');
        row.className = 'mishu-contact';
        const label = document.createElement('label');
        const input = document.createElement('input');
        input.type = 'checkbox';
        input.value = task.id;
        input.checked = roster.selectedIds.includes(task.id);
        const title = document.createElement('span');
        title.textContent = task.title && task.title !== task.id ? task.title : '未命名对话';
        const details = document.createElement('small');
        const time = new Date(task.lastActivityAt).toLocaleString('zh-CN', {dateStyle:'short',timeStyle:'short'});
        details.textContent = [task.engine === 'pi' ? 'Pi' : task.engine, time].join(' · ');
        title.append(details);
        label.append(input, title);
        row.append(label);
        const shortId = task.id.slice(0,8);
        const full = document.createElement('code');
        full.textContent = task.id;
        full.id = 'mishu-contact-' + body.childElementCount;
        const reveal = document.createElement('button');
        reveal.type = 'button';
        reveal.textContent = shortId;
        reveal.title = '查看完整 ID';
        reveal.setAttribute('aria-controls', full.id);
        const showId = visible => {
          full.hidden = !visible;
          reveal.setAttribute('aria-expanded', String(visible));
        };
        showId(roster.candidates.some(other => other.id !== task.id && other.id.slice(0,8) === shortId));
        reveal.addEventListener('click', () => showId(full.hidden));
        row.append(reveal, full);
        body.append(row);
      }
      showPage(0);
      updateSelection();
    } catch (error) {
      if (!signal.aborted) status.textContent = error.message;
    }
  }
  return {open, close};
}

function projectPanel(container,roster,call,signal) {
  const panel=document.createElement('details');
  const add=(tag,text,parent=panel)=>{
    const node=document.createElement(tag);
    node.textContent=text;
    parent.append(node);
    return node;
  };
  add('summary','任务目标');
  const input=add('textarea','');
  input.placeholder='第一行写目标。需要派工时，每行写“交给对话名：具体任务”，登记后再确认。';
  input.setAttribute('aria-label','任务目标');
  input.maxLength=4000;
  const submit=add('button','登记目标');
  submit.type='button';
  submit.className='btn';
  const feedback=add('p','');
  feedback.setAttribute('role','status');
  const list=add('div','');
  const render=goal=>{
    const row=add('article','',list);
    const label=state=>({registered:'已登记',not_sent:'尚未派发',reserved:'已登记',held:'待核实',unavailable:'授权或绑定待核实',
      accepted:'已接收',queued:'排队中',running:'执行中',waiting:'等待确认',blocked:'受阻',failed:'失败',cancelled:'已取消',
      uncertain:'结果未知',settled:'轮次结束',unverified:'待核实结果',completed:'执行完成'})[state]??'待核实';
    add('strong',goal.text??'目标暂不可用',row);
    add('small',label(goal.state)+' · '+goal.operationId,row);
    for (const task of goal.tasks??[]) {
      const detail=add('details','',row);
      add('summary',task.engine+' · '+task.id+' · '+label(task.state),detail);
      add('small','会话 '+task.session+' · '+(task.assignment??task.requestId),detail);
      for (const step of task.timeline??[]) add('div',new Date(step.at).toLocaleString()+' · '+label(step.kind),detail);
      if (task.result && task.result==='/api/conversations/'+encodeURIComponent(task.id)+'/commands?requestId='+encodeURIComponent(task.assignment)) {
        const link=add('a','核对原号回执',detail);
        link.href=task.result;
        link.target='_blank';
        link.rel='noopener';
      }
    }
    if (goal.tasks?.length) {
      const note=add('span','',row);
      note.setAttribute('role','status');
      const update=async(action,button)=>{
        if(button.disabled)return;
        const controls=row.querySelectorAll('button');
        for(const control of controls)control.disabled=true;
        try{
          const current=await call({action,operationId:goal.operationId,
            ...(action==='dispatchGoal'&&{expectedRevision:goal.revision})},signal);
          if(signal.aborted)return;
          if(current.operationId!==goal.operationId)throw Error();
          row.replaceWith(render(current));
        }catch{
          if(!signal.aborted){
            note.textContent='派工结果待核实，请按原号查询。';
            read.disabled=false;
          }
        }
      };
      const read=add('button','按原号查询',row);
      read.type='button';
      read.onclick=()=>update('goalStatus',read);
      if (goal.revision===roster.revision && goal.tasks.some(t=>t.state==='not_sent') &&
          goal.tasks.every(t=>['completed','not_sent'].includes(t.state))) {
        const send=add('button','确认派发未发送的任务',row);
        send.type='button';
        send.onclick=()=>update('dispatchGoal',send);
      }
    }
    return row;
  };
  for (const goal of roster.goals) render(goal);
  let pending;
  submit.onclick=async()=>{
    if(submit.disabled || !input.value.trim()) return;
    const operationId=pending??randomId();
    input.disabled=submit.disabled=true;
    feedback.textContent='正在核对目标…';
    try{
      let result;
      if (!pending) {
        try {result=await call({action:'submitGoal',operationId,expectedRevision:roster.revision,text:input.value},signal);}
        catch(error) {
          if (signal.aborted) return;
          if (error.status===409) {input.disabled=false;feedback.textContent='目标未确认，请重新打开核对名单和目标。';return;}
        }
      }
      result??=await call({action:'goalStatus',operationId},signal);
      if (signal.aborted) return;
      if (result.operationId!==operationId || result.text!==input.value) throw Error();
      list.prepend(render(result));
      pending=undefined;
      input.value='';
      input.disabled=false;
      submit.textContent='登记目标';
      feedback.textContent='';
    }catch{
      if (!signal.aborted) {
        pending=operationId;
        submit.textContent='按原号查询';
        feedback.textContent='登记结果待核实 · '+operationId;
      }
    }finally{if(!signal.aborted)submit.disabled=false;}
  };
  container.replaceChildren(panel);
}
