const launchReasons={
  native_executable_missing:'未找到启动程序，请检查 Host 上的 CLI 安装和启动路径',
  native_executable_denied:'启动程序没有执行权限，请检查 Host 上的文件权限',
  native_probe_timeout:'CLI 版本检查超时，请在 Agent 列表重新检查',
  native_probe_failed:'CLI 版本检查失败，请核对启动程序及依赖',
  native_version_unsupported:'CLI 版本不受支持，请使用已验证版本',
  native_not_configured:'Host 尚未配置这个 Agent',
  native_login_required:'请先登录这个 Agent，再重新检查',
  native_auth_unverified:'暂时无法确认登录状态，请重新检查',
  native_start_failed:'启动失败，请检查启动程序及依赖',
  native_process_exited:'进程已退出，请先核对上一条消息状态再重新打开对话',
  native_input_closed:'进程通信已中断，请先核对上一条消息状态',
  native_initialize_timeout:'初始化握手超时，请检查 CLI 状态',
  native_initialize_failed:'初始化失败，请核对 CLI 版本和配置',
  native_workspace_unavailable:'工作目录不可用，请核对存储状态',
  native_resource_exhausted:'启动资源不足，请检查磁盘、内存及进程限制',
  native_prepare_failed:'启动准备失败，请检查写入保护和存储状态',
  source_group_lock_changed:'写入锁身份已改变，请先核实挂载和存储绑定'
};
export function launchFailureText(frame){
  if(frame.code!=='operation_failed'||!['pi','codex'].includes(frame.engine)||!Object.hasOwn(launchReasons,frame.reasonCode))return '';
  return (frame.engine==='codex'?'Codex':'Pi')+' · '+launchReasons[frame.reasonCode]+'（'+frame.reasonCode+'）';
}

// Availability is observed per engine. Scope changes invalidate all late responses.
export function createEngineDirectory({fetch: request = globalThis.fetch, ids: fallbackIds = [], onChange}) {
  let ids=fallbackIds, scope, generation = 0, rows = new Map(), pending = new Map(), individual = false;
  let abort = new AbortController();
  const publish = metadata => onChange([...rows.values()], metadata);
  const current = epoch => epoch === generation;
  const read = async path => {
    const response = await request(path, {cache:'no-store',signal:AbortSignal.any([abort.signal,AbortSignal.timeout(18000)])});
    if (!response.ok) throw Object.assign(Error('Agent metadata unavailable'),{status:response.status});
    return response.json();
  };
  function discover(data) {
    const catalog = new Map();
    for (const row of data.engines) {
      if (typeof row?.id !== 'string' || !/^[a-z][a-z0-9-]{0,49}$/.test(row.id) || row.id==='directory') continue;
      catalog.set(row.id,row);
    }
    ids = [...catalog.keys()];
    return {...data, engines:[...catalog.values()]};
  }
  function observed(id, row, previous) {
    if (!row || row.id !== id || typeof row.available !== 'boolean') throw Error('Invalid Agent observation');
    if (row.status === 'unverified' && previous?.available) {
      rows.set(id, {...previous, checking:false, stale:true, retry:true});
      return;
    }
    rows.set(id, {...row, checking:false, retry:!row.available});
  }
  function failed(id, previous, legacy = false) {
    rows.set(id, previous?.available
      ? {...previous,checking:false,stale:true,retry:true}
      : {id,available:legacy && id==='pi',status:'unverified',retry:true});
  }
  function refresh(id, force = false) {
    if (!ids.includes(id) || scope === undefined) return Promise.resolve();
    if (pending.has(id)) return pending.get(id);
    if (!individual) return refreshLegacy(generation);
    const epoch = generation, previous = rows.get(id);
    rows.set(id, {...previous,id,checking:true});
    let transient = false;
    const work = read('/api/engines/' + id + (force ? '/retry' : '')).then(data => {
      transient = data.engine?.status === 'unverified';
      if (current(epoch)) observed(id, data.engine, previous);
    }).catch(error => {
      transient = [502,503,504].includes(error.status) || error.name === 'TimeoutError' || error.name === 'TypeError';
      if (current(epoch)) failed(id, previous);
    }).finally(() => {
      if (!current(epoch)) return;
      const observation = rows.get(id);
      pending.delete(id);
      publish();
      // Only a failed initial read. A manual retry replaces the observation.
      if (!force && transient && !observation?.available) setTimeout(() => {
        if (current(epoch) && rows.get(id) === observation) void refresh(id,true);
      }, 400);
    });
    pending.set(id, work);
    publish();
    return work;
  }
  function refreshLegacy(epoch) {
    if (pending.has('legacy')) return pending.get('legacy');
    const work = read('/api/engines').then(data => {
      if (!current(epoch)) return;
      if (!Array.isArray(data.engines)) throw Error('Invalid Agent directory');
      data=discover(data);
      for (const id of ids) {
        const row = data.engines.find(row => row?.id === id);
        if (row) observed(id, row, rows.get(id));
        else failed(id, rows.get(id), true);
      }
      publish(data);
    }).catch(() => {
      if (current(epoch)) { for (const id of ids) failed(id, rows.get(id), true); publish(); }
    }).finally(() => { if (current(epoch)) pending.delete('legacy'); });
    pending.set('legacy', work);
    return work;
  }
  function setScope(next) {
    if (next === scope) return;
    generation++;
    abort.abort();
    abort = new AbortController();
    scope = next;
    ids = fallbackIds;
    rows = new Map();
    pending = new Map();
    individual = false;
    publish(null);
    if (scope === undefined) return;
    const epoch = generation;
    void read('/api/engines/directory').then(data => {
      if (!current(epoch)) return;
      if (data.independentReadiness !== true || !Array.isArray(data.engines)) throw Error('Legacy Agent directory');
      individual = true;
      publish(discover(data));
      for (const id of ids) void refresh(id);
    }).catch(() => { if (current(epoch)) void refreshLegacy(epoch); });
  }
  return {setScope, retry:id=>refresh(id,true)};
}
