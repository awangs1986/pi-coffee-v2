// Native display pagination is separate from the live latest-message area.
const endpoint=(id,action,params)=>`/api/conversations/${encodeURIComponent(id)}/${action}?${new URLSearchParams(params)}`;
export function historyRetry(error,attempt){
 const code=error?.error??error?.code;
 if(code!=='history_read_busy'&&!(code==='operation_failed'&&error.message==='history_read_busy'))return;
 const message={capacity:'历史读取容量已满',queue_timeout:'历史读取排队超时',slow_read:'历史读取较慢'}[error.pressure]||'历史读取繁忙';
 const initial=Number.isFinite(error.retryAfterMs)?Math.max(500,error.retryAfterMs):1000;
 return {message,delay:attempt<2?Math.min(4000,initial*2**attempt):null};
}
function waitForRead(ms,signal){
 return new Promise(resolve=>{
  function finish(){clearTimeout(timer);signal?.removeEventListener('abort',finish);resolve();}
  const timer=setTimeout(finish,ms);
  signal?.addEventListener('abort',finish,{once:true});
 });
}
async function read(url,fetcher,current,status,signal,userScope){
 for(let attempt=0;current();attempt++){
  const timeout=AbortSignal.timeout(10000);
  const response=await fetcher(url,{cache:'no-store',signal:signal?AbortSignal.any([signal,timeout]):timeout});
  if(!current())return;
  if(response.status===409)throw Error('历史分页已过期，请重新打开对话');
  const body=await response.json().catch(()=>null);
  if(userScope!==undefined&&body?.userScope!==undefined&&userScope!==body.userScope)
   throw Error('账号已切换，请重新打开对话');
  if(response.ok)return body;
  const retry=response.status===503?historyRetry(body,attempt):undefined;
  if(!retry)throw Error('历史读取失败，请重试');
  if(!retry.delay||document.visibilityState==='hidden')throw Error(retry.message+'，请手动重试');
  if(!current())return;
  status.textContent=retry.message+'，稍后自动重试…';
  await waitForRead(retry.delay,signal);
  if(document.visibilityState==='hidden')throw Error(retry.message+'，请手动重试');
 }
}
// The gateway uses chunked transfer. Bound decoded bytes even when no
// Content-Length is available. Larger entries remain explicitly readable.
const AUTO_LIMIT=64*1024;
async function readOriginal(response,auto){
 if(!auto)return response.json();
 if(Number(response.headers.get('content-length'))>AUTO_LIMIT){await response.body?.cancel();return;}
 const reader=response.body?.getReader();
 if(!reader)return;
 const decoder=new TextDecoder();
 let remaining=AUTO_LIMIT,raw='';
 try{
  for(;;){
   const {done,value}=await reader.read();
   if(done)return JSON.parse(raw+decoder.decode());
   remaining-=value.byteLength;
   if(remaining<0){await reader.cancel();return;}
   raw+=decoder.decode(value,{stream:true});
  }
 }finally{reader.releaseLock();}
}

// Tokens point at a single entry in the Host's short-lived native page cache.
// Do not turn them into a transcript download, persist them, or fetch all pages.
export function createRecentContent({id,isCurrent,fetcher=fetch}){
 const scope=new AbortController();
 const jobs=new WeakMap();
 const queue=[];
 let running=false;
 const observer=typeof IntersectionObserver==='function'?new IntersectionObserver(rows=>{
  for(const {target,isIntersecting} of rows){
   if(!isIntersecting)continue;
   observer.unobserve(target);
   jobs.get(target)?.load(true);
  }
 },{rootMargin:'120px 0px'}):null;
 async function drain(){
  if(running)return;
  running=true;
  try{while(queue.length&&!scope.signal.aborted)await queue.shift()();}
  finally{running=false;}
 }
 function attach(node,item,apply,unchanged=()=>true){
  if(!item.contentToken)return;
  const button=document.createElement('button');
  button.type='button';button.className='msg-tool recent-content';
  const text=item.kind==='assistant'||item.kind==='user';
  const label=text?'展开全文':item.kind==='tool'?'查看完整工具内容':'展开完整内容';
  button.textContent=label;
  const copy=node.querySelector('.msg-tools .msg-tool');
  if(copy){copy.textContent='复制预览';copy.title='仅复制当前显示的预览';}
  (node.querySelector('.msg-tools')||node).append(button);
  const valid=()=>!scope.signal.aborted&&isCurrent()&&button.isConnected&&node.contains(button)&&unchanged();
  let pending;
  function finish(){
   pending?.abort();
   observer?.unobserve(node);jobs.delete(node);
   if(copy){copy.textContent='复制';copy.title='复制完整内容';copy.classList.remove('done');}
   button.remove();
  }
  function load(auto){
   if(button.disabled||!valid())return;
   button.disabled=true;button.textContent='正在读取原文…';
   observer?.unobserve(node);
   const run=async()=>{
    if(!valid())return;
    try{
     pending=new AbortController();
     const signal=AbortSignal.any([scope.signal,pending.signal,AbortSignal.timeout(10000)]);
     const response=await fetcher(endpoint(id,'recent-content',{token:item.contentToken}),{signal,cache:'no-store'});
     if(!valid()){await response.body?.cancel();return;}
     if(!response.ok){
      if(response.status===409){button.textContent='预览已过期，请重新打开对话读取原文';return;}
      throw Error();
     }
     // Old Hosts do not include a size hint with the token. Defer large bodies
     // to an explicit click. Never speculatively parse tool JSON or diffs.
     const value=await readOriginal(response,auto);
     pending=undefined;
     if(!valid())return;
     if(!value){button.textContent=label;return;}
     const {entry}=value;
     if(entry?.id!==item.id||entry.kind!==item.kind||
        (item.sourceMessageKey&&entry.sourceMessageKey!==item.sourceMessageKey)||
        (text&&(typeof entry.text!=='string'||!entry.text.startsWith(item.text||''))))throw Error();
     apply(entry,auto);
     finish();
    }catch{if(valid())button.textContent='原文读取失败，点击重试';}
    finally{pending=undefined;button.disabled=false;}
   };
   if(auto)queue.push(run);else queue.unshift(run);
   void drain();
  }
  button.onclick=()=>load(false);
  jobs.set(node,{load,finish});
  if(text)observer?.observe(node);
 }
 return {attach,signal:scope.signal,finish:node=>jobs.get(node)?.finish(),close(){scope.abort();queue.length=0;observer?.disconnect();}};
}
export function recentHistoryPanel({id,cursor,mode,isCurrent,renderEntry,releaseEntry,fetcher=fetch,signal,userScope}){
 const root=document.createElement('section');root.className='recent-history-pages';
 const controls=document.createElement('div'),older=document.createElement('button'),back=document.createElement('button'),status=document.createElement('span'),body=document.createElement('div');
 for(const [button,text] of [[older,'加载更早记录'],[back,'返回较新一页']]){button.type='button';button.className='msg-tool';button.textContent=text;}
 body.hidden=true;back.hidden=true;older.hidden=!cursor;controls.append(older,back,status);root.append(controls,body);
 let next=cursor,busy=false,position=-1;const visited=[];
 const current=()=>!signal?.aborted&&isCurrent()&&root.isConnected;
 status.setAttribute('role','status');
 function clearPage(){
  for(const node of body.children)releaseEntry?.(node);
  body.replaceChildren();
 }
 async function load(token,index){
  if(busy||!token||!current())return;busy=true;older.disabled=back.disabled=true;status.textContent='正在读取…';
  try{const page=await read(endpoint(id,'recent-page',{cursor:token,displayMode:mode}),fetcher,current,status,signal,userScope);if(!current())return;
   if(!Array.isArray(page?.entries)||page.entries.length>40)throw Error('无效的历史分页');
   if(index===visited.length){visited.push(token);if(visited.length>64){visited.shift();index--;}}
   position=index;next=page.olderCursor;clearPage();body.hidden=false;
   for(const item of page.entries)body.append(renderEntry(item));
   older.hidden=!next;back.hidden=false;status.textContent=page.entries.length?'':'这一页没有可显示的消息，可继续加载更早记录';
  }catch(error){if(current())status.textContent=error.message;}finally{busy=false;older.disabled=back.disabled=false;}
 }
 older.onclick=()=>{if(position<visited.length-1)visited.splice(position+1);void load(next,position+1);};
 back.onclick=()=>{if(busy)return;if(position<=0){position=-1;next=cursor;clearPage();body.hidden=true;back.hidden=true;older.hidden=!next;status.textContent='';}else void load(visited[position-1],position-1);};
 return root;
}
