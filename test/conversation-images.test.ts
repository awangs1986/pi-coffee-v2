// @vitest-environment jsdom
import {expect,it,vi} from 'vitest';
import {bindWorkspaceArtifactLinks} from '../public/workspace-artifacts.js';
import {assistantNode,renderMarkdown,userBubble} from '../public/render.js';
import {canonicalTaskPath} from '../public/task-file-reference.js';
import {createAnswerDeliveries} from '../public/answer-deliveries.js';
import {ConversationSyncView} from '../public/conversation-sync-view.js';

it('keeps authored downloads outside the text budget and leaves fenced examples inert',()=>{
 const link='[original](../artifacts/report.zip)';
 for(const n of [8192,8193,16400]){
  const text='x'.repeat(n-link.length-2)+'\n\n'+link;
  const answer=assistantNode({id:'report',text});
  expect(answer.querySelector('a[data-workspace-path="../artifacts/report.zip"]')?.textContent).toContain('original');
 }
 const example=assistantNode({id:'ex',text:'~'.repeat(3)+'md\n'+'x'.repeat(8190)+'\n'+link+'\n~~~'});
 expect(example.querySelector('a[data-workspace-path]')).toBeNull();
});

it('keeps a file on the visible text page actionable after the initial reference batch fills',()=>{
 const first=Array.from({length:40},(_,i)=>'[output '+i+'](../artifacts/file-'+i+'.zip)').join('\n');
 const rich=assistantNode({id:'many',text:first+'\n'+'body '.repeat(4000)+'\n[final output](../artifacts/last.zip)'});
 expect(rich.querySelector('[data-workspace-path="../artifacts/file-39.zip"]')).not.toBeNull();
 expect(rich.querySelector('[data-workspace-path="../artifacts/last.zip"]')?.textContent).toBe('final output');
 const answer=assistantNode({id:'paged',text:first+'\n'+'body '.repeat(7600)+'\n[final output](../artifacts/last.zip)'});
 document.body.append(answer);
 expect(answer.querySelector('[data-workspace-path="../artifacts/last.zip"]')?.textContent).toBe('final output');
 const previous=answer.querySelector<HTMLButtonElement>('[data-text-page="previous"]')!;
 expect(previous.disabled).toBe(false);
 for(let n=0;n<8&&!previous.disabled;n++)previous.click();
 expect(previous.disabled).toBe(true);
 expect(answer.querySelector('[data-workspace-path="../artifacts/file-39.zip"]')).not.toBeNull();
});

it('retries a failed image in place after an unchanged file grant is usable again',async()=>{
 const root=document.createElement('div');document.body.append(root);
 root.innerHTML=renderMarkdown('![result](../artifacts/result.svg)');
 const recover=vi.fn(async()=>true);
 bindWorkspaceArtifactLinks(root,()=>'/same-preview',{recover});
 const image=root.querySelector('img')!;
 image.dispatchEvent(new Event('error'));
 await vi.waitFor(()=>expect(recover).toHaveBeenCalledTimes(1));
 await vi.waitFor(()=>expect(image.hidden).toBe(false));
 expect(image.getAttribute('src')).toBe('/same-preview');
 image.dispatchEvent(new Event('load'));
 expect(root.querySelector<HTMLElement>('.workspace-image-status')!.hidden).toBe(true);
});

it('reads local Markdown destinations as URLs without decoding literal file names twice',()=>{
 const root=document.createElement('div');
 root.innerHTML=renderMarkdown('[A](../artifacts/%E5%9B%BE%20%2520%23.svg?view=1#L2) ![B](../images/ok%20file.png#preview)');
 bindWorkspaceArtifactLinks(root,(action,path)=>'/'+action+'?'+new URLSearchParams({path}));
 expect(new URL(root.querySelector('a')!.href).searchParams.get('path')).toBe('../artifacts/图 %20#.svg');
 expect(new URL(root.querySelector('img')!.src).searchParams.get('path')).toBe('../images/ok file.png');
});

it('keeps a completed image reply visible when the next turn is running', async()=>{
  const container=document.createElement('div');document.body.append(container);
  const view=new ConversationSyncView({container,scroller:container,repository:{},context:()=>({conversationId:'task'})});
  view.select('task');
  view.show({conversationId:'task',bindingEpoch:'epoch',runState:'running',appliedRevision:'2',entries:[{id:'reply',kind:'assistant',entityRevision:'1',text:'![Preview](../attachments/preview.webp)'}]});
  // A completed prior message is not an in-progress Markdown stream merely
  // because the conversation has started another turn.
  expect(container.querySelector('img[data-workspace-path]')).not.toBeNull();
  expect(container.querySelector('a.artifact-download')).not.toBeNull();
});

it('formats completion with unchanged text and preserves previews during later runs', async()=>{
 const container=document.createElement('div');document.body.append(container);
 const view=new ConversationSyncView({container,scroller:container,repository:{},context:()=>({conversationId:'task'})});view.select('task');
 const state={conversationId:'task',bindingEpoch:'epoch',runState:'running',entries:[{id:'reply',kind:'assistant',entityRevision:'1',status:'inProgress',text:'![Preview](../attachments/preview.webp)'}]};
 view.show(state);expect(container.querySelector('img')).toBeNull();
 view.show({...state,entries:[{...state.entries[0],entityRevision:'2',status:'completed'}]});
 await vi.waitFor(()=>expect(container.querySelector('img')).not.toBeNull());
 view.show({...state,runState:'idle',entries:[{...state.entries[0],entityRevision:'2',status:'completed'}]});
 expect(container.querySelector('img')).not.toBeNull();
 view.clear();
});

it('binds late grants to preview/download and gives visible failure feedback',()=>{
 const root=document.createElement('div');root.innerHTML=renderMarkdown('![Preview](../attachments/preview.webp)');document.body.append(root);
 bindWorkspaceArtifactLinks(root,()=>null);
 const image=root.querySelector('img')!,download=root.querySelector('.artifact-download')!;
 expect(image.hasAttribute('src')).toBe(false);expect(download.hasAttribute('href')).toBe(false);
 const endpoint=(action:string,path:string)=>'https://files.example/'+action+'?path='+encodeURIComponent(path);
 bindWorkspaceArtifactLinks(root,endpoint);
 expect(image.src).toContain('/preview?');expect(download.getAttribute('href')).toContain('/workspace-download?');
 image.dispatchEvent(new Event('error'));expect(image.hidden).toBe(true);expect(root.textContent).toContain('图片无法显示');
 bindWorkspaceArtifactLinks(root,(action:string,path:string)=>endpoint(action,path)+'&renewed=1');
 image.dispatchEvent(new Event('load'));expect(image.hidden).toBe(false);expect(root.querySelector('.workspace-image-status')?.hasAttribute('hidden')).toBe(true);
});

it('downloads ordinary local file links and preserves embedded image preview',()=>{
 const root=document.createElement('div');
 root.innerHTML=renderMarkdown('[APK](/home/fixture/project/workspace/build/app.apk) [ZIP](build/app.zip) [Attachment](../attachments/data.csv)\n\n![Preview](images/picture.png)');
 const endpoint=(action:string,path:string)=>'https://files.example/'+action+'?path='+encodeURIComponent(path);
 bindWorkspaceArtifactLinks(root,()=>null);
 for(const a of root.querySelectorAll('a[data-workspace-path]'))expect(a.hasAttribute('href')).toBe(false);
 bindWorkspaceArtifactLinks(root,endpoint);
 const links=[...root.querySelectorAll<HTMLAnchorElement>('a[data-workspace-path]')];
 for(const label of ['APK','ZIP','Attachment'])expect(links.find(a=>a.textContent===label)?.href).toContain('/workspace-download?');
 expect(root.querySelector<HTMLImageElement>('img')!.src).toContain('/preview?');
 expect(root.querySelector<HTMLAnchorElement>('a:has(img)')!.href).toContain('/preview?');
 expect(root.querySelector<HTMLAnchorElement>('.artifact-download')!.href).toContain('/workspace-download?');
 bindWorkspaceArtifactLinks(root,(action,path)=>endpoint(action,path)+'&renewed=1');
 expect(links[0].href).toContain('&renewed=1');
});


it('turns a native visualize HTML marker into a scoped downloadable file',()=>{
 const root=document.createElement('div');
 root.innerHTML=renderMarkdown('\uE200visualize\uE202{"path":"/synthetic/task/workspace/output/animation.html"}\uE201');
 const link=root.querySelector<HTMLAnchorElement>('a.visualization-download');
 expect(link,'native visualization output needs an actual download link').not.toBeNull();
 expect(link!.textContent).toContain('下载 HTML');
 expect(root.textContent).not.toContain('visualize');
 bindWorkspaceArtifactLinks(root,()=>null);expect(link!.hasAttribute('href')).toBe(false);
 bindWorkspaceArtifactLinks(root,(action,path)=>'/files/'+action+'?path='+encodeURIComponent(path));
 expect(link!.getAttribute('href')).toContain('/workspace-download?');
 expect(link!.dataset.workspacePath).toBe('/synthetic/task/workspace/output/animation.html');
});

it('leaves visualize examples in code inert and rejects remote or malformed references',()=>{
 const marker='\uE200visualize\uE202{"path":"output/animation.html"}\uE201';
 for(const text of ['`'+marker+'`','```text\n'+marker+'\n```','\uE200visualize\uE202{"path":"https://example.test/animation.html"}\uE201','\uE200visualize\uE202{invalid}\uE201']){
  const root=document.createElement('div');root.innerHTML=renderMarkdown(text);
  expect(root.querySelector('.visualization-download')).toBeNull();
  expect(root.querySelector('iframe,script')).toBeNull();
 }
});


it('escapes visualize filenames instead of turning them into chat markup',()=>{
 const path='output/quote\"<img src=x onerror=alert(1)>.html';
 const root=document.createElement('div');root.innerHTML=renderMarkdown('\uE200visualize\uE202'+JSON.stringify({path})+'\uE201');
 const link=root.querySelector<HTMLElement>('.visualization-download')!;
 expect(link.dataset.workspacePath).toBe(path);expect(root.querySelector('img,script,iframe')).toBeNull();
 expect(link.hasAttribute('onerror')).toBe(false);
});


it('shows linked and delivered pictures inline above collapsed downloads, also on bounded replies',async()=>{
 const root=document.createElement('div');document.body.append(root);
 const path='../artifacts/chart.png', other='../artifacts/output.svg';
 const short=assistantNode({id:'short',text:'[图表]('+path+') [下载原图]('+path+')'});
 const long=assistantNode({id:'long',text:'x'.repeat(10000)+' ![图表]('+path+')'});
 const embed=assistantNode({id:'embed',text:'![图表]('+path+') [原图]('+path+')'});
 root.append(short,long,embed);
 const endpoint=(p:string,v:string|undefined,action='workspace-download')=>'/'+action+'?'+new URLSearchParams({path:p,...(v?{version:v}:{})});
 const controller=createAnswerDeliveries({root,context:()=> 'task',endpoint,
  load:async()=>[{key:'native-message:short',files:[{path,version:'v1',available:true},{path:other,version:'v2',available:true},{path:'output.zip',available:true}]}],
  bindReferences:row=>bindWorkspaceArtifactLinks(row,(action,p)=>controller.referenceUrl(row,action,p))});
 controller.refresh();
 await vi.waitFor(()=>expect(short.querySelectorAll('img[src]')).toHaveLength(2));
 expect(short.querySelector('details')?.open).toBe(false);
 expect(short.querySelector('details img')).toBeNull();
 expect(short.querySelector('img')?.getAttribute('src')).toBe(endpoint(path,'v1','preview'));
 expect(short.querySelector('a')?.getAttribute('href')).toBe(endpoint(path,'v1'));
 expect(long.querySelectorAll('img[src]')).toHaveLength(1);
 expect(embed.querySelectorAll('img[src]')).toHaveLength(1);
 const original=short.querySelector('img');controller.refresh();expect(short.querySelector('img')).toBe(original);
 root.remove();
});

it('shows a saved user image attachment once, including when its native image bytes are absent',()=>{
 const input={text:'图片',files:[{name:'shot.png',path:'../attachments/shot.png'}]};
 expect(userBubble(input).querySelector('img')?.dataset.workspacePath).toBe('../attachments/shot.png');
 expect(userBubble({...input,images:[{mimeType:'image/png',data:'AA=='}]}).querySelectorAll('img')).toHaveLength(1);
});

it('keeps temporary paths inert in an old answer and offers its published file instead',async()=>{
 const root=document.createElement('div');
 const cwd='/tmp/fixture/task/workspace';
 const filename='WAR3-ALGORITHM-HANDOFF.md';
 const published='../artifacts/'+filename;
 const transient='/tmp/war3-handoff-sample/'+filename;
 const response=assistantNode({id:'recovered',text:[
  '[提取的交接报告]('+transient+')',
  '[已发布的图](/tmp/fixture/task/artifacts/map.png)',
  '[任务外路径](../../other/report.zip)',
  '[沙盒路径](sandbox:/mnt/data/report.zip)',
  '[编码后的临时路径](%2Ftmp%2Fexample.zip)',
  '![未发布的截图](/tmp/war3-handoff-sample/screenshot.png)',
  '[Codex 原生图片](/home/fixture/.codex/generated_images/native-id/exec-synthetic.png)',
 ].join('\n')});
 root.append(response);document.body.append(root);
 const endpoint=vi.fn((path:string,version?:string,action='workspace-download')=>'/'+action+'?'+new URLSearchParams({path,...(version?{version}:{})}));
 const controller=createAnswerDeliveries({root,context:()=> 'task',canonical:path=>canonicalTaskPath(path,cwd),endpoint,
  load:async()=>[{key:'native-message:recovered',files:[{path:published,version:'fixture-version',available:true}]}],
  bindReferences:row=>bindWorkspaceArtifactLinks(row,(action,path)=>controller.referenceUrl(row,action,path))});
 controller.refresh();
 await vi.waitFor(()=>expect(response.querySelector('.answer-deliveries a')?.getAttribute('href')).toContain('fixture-version'));
 expect(response.querySelector('a[data-workspace-path="'+transient+'"]')?.hasAttribute('href')).toBe(false);
 expect(response.querySelector('a[data-workspace-path="../../other/report.zip"]')?.hasAttribute('href')).toBe(false);
 expect(response.querySelector('a[data-workspace-path="/mnt/data/report.zip"]')?.hasAttribute('href')).toBe(false);
 expect(response.querySelector('a[data-workspace-path="/tmp/example.zip"]')?.hasAttribute('href')).toBe(false);
 expect(response.querySelector('img[data-workspace-path$="/screenshot.png"]')?.hasAttribute('src')).toBe(false);
 expect(response.textContent).toContain('文件未保存到任务产物');
 expect(response.querySelector('a[data-workspace-path$="/map.png"]')?.getAttribute('href')).toContain('workspace-download');
 expect(response.querySelector('a[data-workspace-path$="/exec-synthetic.png"]')?.getAttribute('href')).toContain('workspace-download');
 expect(endpoint.mock.calls.map(([path])=>path)).not.toContain(transient);
 root.remove();
});
