// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest';
import { createEngineDirectory } from '../public/engine-directory.js';
import { createAnswerDeliveries } from '../public/answer-deliveries.js';
import { appendPluginVersions } from '../public/plugin-versions.js';
import { assistantNode } from '../public/render.js';
import { renderConversationPreview } from '../public/conversation-preview-view.js';

afterEach(() => { vi.useRealTimers(); document.body.replaceChildren(); });

it('serves an explicit link that is also an observed delivery only after checking its original version',async()=>{
 vi.useFakeTimers();
 const root=document.createElement('div');document.body.append(root);
 const row=assistantNode({id:'checked',text:'[Original report](report.zip)'});root.append(row);
 const reply=Promise.withResolvers<unknown>();
 const path='report.zip';
 const files=createAnswerDeliveries({root,context:()=> 'task',load:()=>reply.promise,
   endpoint:(p,version)=>'/files/'+p+'?version='+String(version)});
 files.refresh();
 expect(files.referenceUrl(row,'workspace-download',path)).toBeNull();
 await vi.advanceTimersByTimeAsync(70);
 reply.resolve([{key:'native-message:checked',files:[{path,available:true,version:'original'}]}]);
 await vi.advanceTimersByTimeAsync(5);
 expect(files.referenceUrl(row,'workspace-download',path)).toBe('/files/report.zip?version=original');
 expect(row.querySelector('.answer-deliveries')).toBeNull();
});

it('offers one preview and the original download for image and Markdown deliverables',async()=>{
 vi.useFakeTimers();
 const root=document.createElement('div');document.body.append(root);
 root.append(assistantNode({id:'a',text:'[drawing](../artifacts/map.svg)'}));
 const paths=['../artifacts/map.svg','../artifacts/memo.md','../artifacts/archive.zip'];
 const deliveries=createAnswerDeliveries({root,context:()=> 'owner/task',endpoint:path=>'/download/'+path,
   load:async()=>[{key:'native-message:a',files:paths.map(path=>({path,available:true}))}]});
 deliveries.refresh();await vi.advanceTimersByTimeAsync(100);
 expect([...root.querySelectorAll<HTMLButtonElement>('button[data-preview-path]')].map(b=>b.dataset.previewPath).sort()).toEqual(paths.slice(0,2).sort());
 expect(root.querySelectorAll('a[data-delivery-path]')).toHaveLength(2);
});

it('recovers a temporary delivery lookup and offers a bounded manual retry on prolonged failure',async()=>{
 vi.useFakeTimers();
 const root=document.createElement('div');document.body.append(root);root.append(assistantNode({id:'a',text:'done'}));
 let ok=false,reads=0;
 const deliveries=createAnswerDeliveries({root,context:()=> 'a',endpoint:()=>'/original',
   load:async()=>{reads++;if(!ok)throw Object.assign(Error('temporary'),{status:503});return [{key:'native-message:a',files:[{path:'a.zip',available:true}]}];}});
 deliveries.refresh();deliveries.refresh();
 await vi.advanceTimersByTimeAsync(65);ok=true;
 await vi.advanceTimersByTimeAsync(4000);
 expect(root.querySelector('.answer-delivery')?.getAttribute('href')).toBe('/original');
 ok=false;deliveries.refresh(true);
 await vi.advanceTimersByTimeAsync(15000);const exhausted=reads;
 deliveries.refresh();await vi.advanceTimersByTimeAsync(15000);
 expect(reads).toBe(exhausted);expect(root.querySelector('.answer-delivery')).not.toBeNull();
 ok=true;root.querySelector<HTMLButtonElement>('.answer-files-status button')!.click();
 await vi.advanceTimersByTimeAsync(100);
 expect(root.querySelector('.answer-files-status')).toBeNull();expect(reads).toBe(exhausted+1);
});

it('downloads an older retained answer through authoritative history beyond one metadata batch', async () => {
  vi.useFakeTimers();
  const root = document.createElement('div');
  document.body.append(root);
  const entries = Array.from({length: 46}, (_, i) => ({kind:'assistant', id:'row-'+i, text:'Reply '+i}));
  renderConversationPreview(root, {entries}, {cached:false});
  root.querySelector('button')!.click();
  const list = createAnswerDeliveries({root, context:()=>'alice/task', endpoint:path=>'/files/'+path,
    load:async (keys: string[]) => {
      if (keys.length > 40) throw Error('Oversized batch');
      return keys.includes('native-message:row-0') ? [{key:'native-message:row-0', files:[{path:'old.zip', available:true}]}] : [];
    }});
  list.refresh();
  await vi.advanceTimersByTimeAsync(100);
  expect(root.querySelector('[data-delivery-key="native-message:row-0"] .answer-delivery')?.getAttribute('href')).toBe('/files/old.zip');
  renderConversationPreview(root, {entries});
  list.refresh();
  expect(root.querySelector('[data-delivery-key], .answer-delivery')).toBeNull();
});

it('queries only newly visible answer keys after an older page has already been checked',async()=>{
 vi.useFakeTimers();
 const root=document.createElement('div');document.body.append(root);root.append(assistantNode({id:'first',text:'one'}));
 const queries:string[][]=[];
 const files=createAnswerDeliveries({root,context:()=> 'task',endpoint:()=>'/download',load:async(keys:string[])=>{queries.push(keys);return [];}});
 files.refresh();await vi.advanceTimersByTimeAsync(100);
 const second=assistantNode({id:'second',text:'two'});root.append(second);
 files.refresh(false,[second]);await vi.advanceTimersByTimeAsync(100);
 expect(queries).toEqual([['native-message:first'],['native-message:second']]);
});

it('enables an independently checked engine while a second probe is pending and retries only the failed engine', async () => {
  const delayed = Promise.withResolvers<Response>(), login = Promise.withResolvers<Response>();
  const ok = (body: unknown) => new Response(JSON.stringify(body));
  const read = vi.fn(async (path: string) => {
    if (path.endsWith('/directory')) return ok({independentReadiness:true,engines:[{id:'codex'},{id:'grok'}]});
    if (path.endsWith('/grok')) return delayed.promise;
    if (path.endsWith('/grok/retry')) return login.promise;
    return ok({engine:{id:'codex',available:true}});
  });
  let rows: Array<{id: string; available?: boolean; checking?: boolean; stale?: boolean; retry?: boolean}> = [];
  const directory = createEngineDirectory({fetch:read, ids:['codex','grok'], onChange: next => { rows = next; }});
  directory.setScope('alice');
  try {
    await vi.waitFor(() => expect(rows).toEqual(expect.arrayContaining([
      expect.objectContaining({id:'codex',available:true}), expect.objectContaining({id:'grok',checking:true}),
    ])));
    delayed.resolve(new Response('',{status:503}));
    await vi.waitFor(() => expect(rows.find(row=>row.id==='grok')).toMatchObject({available:false,retry:true}));
    const first = directory.retry('grok'), duplicate = directory.retry('grok');
    expect(first).toBe(duplicate);
    login.resolve(ok({engine:{id:'grok',available:true}}));
    await first;
    expect(rows.find(row=>row.id==='grok')?.available).toBe(true);
    expect(read.mock.calls.map(call=>call[0])).toEqual(['/api/engines/directory','/api/engines/codex','/api/engines/grok','/api/engines/grok/retry']);
  } finally { directory.setScope(undefined); }
});

it('keeps a delivery on its own answer across a history repaint and leaves other replies empty', async () => {
  vi.useFakeTimers();
  const root = document.createElement('div');
  document.body.append(root);
  const one = {id:'a',sourceMessageKey:'pi-message:100',text:'已完成'},
    two = {id:'b',sourceMessageKey:'pi-message:200',text:'已完成'};
  root.append(assistantNode(one),assistantNode(two));
  let scope = 'alice/task', available = true;
  const load = vi.fn(async () => [{key:'pi-message:200',files:[{path:'report.html',available},{path:'details.docx',available:true}]}]);
  const deliveries = createAnswerDeliveries({
    root, context:()=>scope, load, endpoint:path=>'/download?path='+encodeURIComponent(path),
  });
  deliveries.refresh();
  await vi.advanceTimersByTimeAsync(60);
  expect(root.firstElementChild!.querySelector('.answer-deliveries')).toBeNull();
  const group = root.lastElementChild!.querySelector('details.answer-deliveries')!;
  expect(group.hasAttribute('open')).toBe(false);
  expect(group.querySelector('a')?.getAttribute('href')).toBe('/download?path=report.html');
  root.replaceChildren(assistantNode(one),assistantNode(two));
  deliveries.refresh();
  expect(root.lastElementChild!.querySelectorAll('.answer-deliveries a')).toHaveLength(2);
  expect(load).toHaveBeenCalledTimes(1);
  available=false;deliveries.refresh(true);await vi.advanceTimersByTimeAsync(60);
  expect(root.lastElementChild!.textContent).toContain('report.html · 文件不可用');
  expect(root.lastElementChild!.querySelectorAll('.answer-deliveries a')).toHaveLength(1);
  scope='bob/other';deliveries.refresh();
  expect(root.querySelector('.answer-deliveries')).toBeNull();
});

it('puts the desktop release before Pi extensions and identifies the Windows package separately',()=>{
  const panel=document.createElement('div');
  appendPluginVersions(panel,[{name:'pi-coffee-lsp',state:'selected'}],{
    availability:'registered',release:'R14 RC2',version:'0.13.0',windowsPackageVersion:'0.9.2'});
  const first=panel.querySelector('section')!;
  expect(first.textContent).toContain('桌面助手 · R14 RC2');
  expect(first.textContent).toContain('Host 插件 0.13.0');
  expect(first.textContent).toContain('Windows 助手包 0.9.2');
  expect(first.nextElementSibling?.textContent).toContain('LSP');
  panel.replaceChildren();
  appendPluginVersions(panel,undefined,{availability:'unavailable'});
  expect(panel.textContent).toContain('桌面助手 · 未注册');
  expect(panel.textContent).not.toContain('Windows 助手包');
});

it('shows actual Host selection independently from the artifact pin, with an older Host fallback', () => {
  const panel = document.createElement('div');
  appendPluginVersions(panel,[{name:'pi-coffee-lsp',state:'override',installedVersion:'0.4.8',
    effectiveVersion:'0.5.0',artifactVersion:'0.4.8',integrity:'sha512-example'}]);
  expect(panel.textContent).toContain('LSP · 使用本地覆盖');
  expect(panel.textContent).toContain('安装 0.4.8 · 选用 0.5.0');
  expect(panel.textContent).toContain('源码来源未核实');
  panel.replaceChildren();
  appendPluginVersions(panel,undefined);
  expect(panel.textContent).toContain('当前 Host 未提供插件版本明细');
});

it('rechecks one transient initial Codex availability failure without a page reload or another Pi probe',async()=>{
 const paths:string[]=[];
 const read=async(path:string)=>{
  paths.push(path);
  if(path.endsWith('/directory'))return Response.json({independentReadiness:true,engines:[{id:'pi'},{id:'codex'}]});
  if(path.endsWith('/codex'))return new Response('',{status:502});
  return Response.json({engine:{id:path.includes('codex')?'codex':'pi',available:true}});
 };
 let rows:any[]=[];
 const directory=createEngineDirectory({fetch:read,onChange:next=>{rows=next;}});
 directory.setScope('alice');
 try{
  await vi.waitFor(()=>expect(rows.filter(row=>row.available)).toHaveLength(2),{timeout:1700});
  expect(paths.filter(path=>path.endsWith('/pi'))).toHaveLength(1);
  expect(paths.filter(path=>path.endsWith('/retry'))).toEqual(['/api/engines/codex/retry']);
 }finally{directory.setScope(undefined);}
});
it('never retries a failed initial engine probe for the previous account',async()=>{
 vi.useFakeTimers();
 const read=vi.fn(async(path:string)=>path.endsWith('/directory')?
  Response.json({independentReadiness:true,engines:[{id:'codex'}]}):new Response('',{status:502}));
 const directory=createEngineDirectory({fetch:read,onChange:()=>{}});
 directory.setScope('alice');
 await vi.advanceTimersByTimeAsync(50);
 directory.setScope(undefined);
 await vi.advanceTimersByTimeAsync(900);
 expect(read.mock.calls.map(([path])=>path)).toEqual(['/api/engines/directory','/api/engines/codex']);
});
