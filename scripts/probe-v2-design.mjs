// Exercise the shipped browser modules through public HTTP and WS boundaries.
// No credentials, user data, external traffic or native agent processes.
import {createServer} from 'node:http';
import {readFile, mkdir, writeFile} from 'node:fs/promises';
import {join, extname} from 'node:path';
import {WebSocketServer} from 'ws';
import {chromium} from 'playwright';
import assert from 'node:assert/strict';

const output = process.env.EVIDENCE_DIR || '.coffee-verification/design';
const prompts = [], errors = [], evidence = [];
async function checkAccount(page) {
  // The avatar used to be taller than the button that clipped it.
  const geometry=await page.locator('#user-btn').evaluate(button=>{
    const box=button.getBoundingClientRect();
    const avatar=document.querySelector('#user-avatar').getBoundingClientRect();
    const dot=document.querySelector('#dot').getBoundingClientRect();
    const name=document.querySelector('#user-name').getBoundingClientRect();
    const status=document.querySelector('#status').getBoundingClientRect();
    return {
      fits:avatar.top>=box.top && avatar.bottom<=box.bottom && avatar.left>=box.left && avatar.right<=box.right,
      size:[avatar.width,avatar.height],dot:[dot.width,dot.height],
      corner:Math.abs(dot.bottom-avatar.bottom)<=2 && Math.abs(dot.right-avatar.right)<=2,
      stacked:name.bottom<=status.top+1 && Math.abs(name.left-status.left)<=1
    };
  });
  assert.deepEqual(geometry,{fits:true,size:[28,28],dot:[10,10],corner:true,stacked:true});
}

async function checkCat(page, selector) {
  const cat=page.locator(selector);
  await cat.waitFor({state:'visible'});
  assert.equal(await cat.getAttribute('viewBox'),'-0.5 -0.5 17 10');
  // Check rendered frames in a live browser. Screenshots freeze CSS animations.
  for(const opacity of ['1','0','1']){
    await page.waitForFunction(({selector,opacity})=>{
      const frames=document.querySelectorAll(selector+' .cat-step');
      return frames.length===2 && getComputedStyle(frames[0]).opacity===opacity &&
        getComputedStyle(frames[1]).opacity!==opacity;
    },{selector,opacity},{timeout:2500});
  }
}
let heads=0;
const tasks = [
  ['review','周五的设计评审'], ['week','整理本周发布计划'],
  ['work','组件库 · 搜索与筛选','design',{lastChange:{startedAt:'2026-12-23T06:00:00Z'}}], ['mobile','移动端导航适配','design',{running:true}],
  ['icons','按钮与图标规范','design'], ['checkout','重构支付结算模块','shop',{running:true}],
  ['hook','Webhook 重试策略','shop',{attention:'finished',completionId:'hook:1'}],
  ['images','准备首页插图','site',{attention:'waiting'}], ['speed','首页性能优化','site'],
  ['assets','整理设计资源','site'], ['chat','访谈记录摘要'], ['notes','会议纪要模板']
].map(([id,name,projectId,state],n)=>{
  const createdAt=new Date(Date.now()-n*60000).toISOString();
  return {id,name,projectId,engine:'codex',workspaceKind:projectId?'project':'chat',createdAt,updatedAt:createdAt,
    creationState:'ready',cwd:'/fixture/'+id,...(projectId?{branch:'feature/icon-search',startSha:'abc'}:{}),...state};
});
const projects = [['design','Design System'],['shop','Checkout Service'],['site','Studio Website']]
  .map(([id,name])=>({id,name,branch:'main',webUrl:'https://forge.example/studio/'+id}));
const files = ['src/IconGrid.tsx','src/useSearch.ts'].map(path=>({path,status:'M',additions:1,deletions:1}));
const patch = files.map(({path})=>['diff --git a/'+path+' b/'+path,'--- a/'+path,'+++ b/'+path,
  '@@ -1,2 +1,2 @@','-const search = query;','+const search = query.trim();',' export default search;'].join('\n')).join('\n');
const history = [
  {kind:'user',text:'给组件库加一个图标搜索功能，支持按名称和样式筛选。'},
  {kind:'tool',name:'read',args:{path:'src/IconGrid.tsx'},result:'export default IconGrid;'},
  {kind:'assistant',text:'## 图标搜索与筛选\n\n已在组件库接入 **名称搜索** 和样式筛选。支持中英文关键词，也可以组合使用。\n\n| 操作 | 结果 |\n| --- | --- |\n| 搜索「方向」 | 匹配箭头图标 |\n| 选择「线性」 | 仅展示线性图标 |\n\n清空搜索框即可恢复全部图标。'}
];
const reply=(res,value)=>{res.writeHead(200,{'content-type':'application/json'});res.end(JSON.stringify(value));};
const server=createServer(async(req,res)=>{
  const path=new URL(req.url,'http://fixture').pathname;
  if(path==='/auth/me')return reply(res,{auth:true,user:'咖啡师'});
  if(path==='/api/me')return reply(res,null);
  if(path==='/api/release')return reply(res,{
    webVersion:'2.0.2',hostVersion:'2.0.2',frontendVersion:'2.0.2',
    webBackendCommit:'abcdef0',hostBackendCommit:'abcdef0',frontendCommit:'abcdef0',
    desktopPlugin:{availability:'registered',release:'R14.2',version:'0.13.2',windowsPackageVersion:'0.9.4'},
    hostPlugins:[{name:'pi-coffee-lsp',state:'selected',installedVersion:'0.4.8',effectiveVersion:'0.4.8',artifactVersion:'0.4.8'}],
  });
  if(path==='/api/engines')return reply(res,{chatEngines:['pi','codex'],engines:[{id:'pi',available:true},{id:'codex',available:true,modelCatalog:true}]});
  if(path==='/api/workspace'){
    let raw='';for await(const chunk of req)raw+=chunk;
    const input=raw?JSON.parse(raw):{};
    if(input.action==='files')return reply(res,{url:'http://'+req.headers.host,scope:input.id,token:'fixture',files:[]});
    if(input.action==='status')return reply(res,{state:'ahead',dirty:true,branch:'feature/icon-search'});
    if(input.action==='changes' && input.scope==='turn' && input.id==='work'){
      const repositories=[{id:'workspace',label:'主工作区',files:2},{id:'repo-design',label:'v2-r10',files:2}];
      const secondary=input.repositoryId==='repo-design';
      return reply(res,{scope:'turn',source:'last',sessionId:input.id,startedAt:'2026-12-23T06:00:00Z',
        base:secondary?'abc45678':'abc12345',target:secondary?'12345678':'23456789',
        repositories,repositoryId:repositories[Number(secondary)].id,files,
        patch:secondary?patch.replaceAll('query.trim()','query.normalize().trim()'):patch});
    }
    if(input.action==='changes')return reply(res,{scope:input.scope||'branch',sessionId:input.id,branch:'feature/icon-search',base:'1111111111',target:'2222222222',files,patch,checks:[],checkpointPaths:files.map(f=>f.path)});
    if(input.action==='archive'||input.action==='restore')tasks.find(t=>t.id===input.id).archived=input.action==='archive';
    if(input.action)return reply(res,{state:'local',files:[]});
    return reply(res,{projects,conversations:tasks,capabilities:{chatWorkspaces:true,forges:{gitea:true,github:true}},
      sidebar:{showGroups:true,pinned:['review','week'],assignments:{},collapsed:[]}});
  }
  if(path==='/api/localsend/v2/workspace-download'){
    if(req.method==='HEAD'&&++heads===1){res.writeHead(503);return res.end();}
    res.writeHead(200,{'content-type':'text/markdown','content-disposition':'attachment; filename=report.md'});
    return res.end('Design report');
  }
  if(path==='/api/localsend/v2/artifacts')return reply(res,{artifacts:[{path:'../artifacts/report.md',available:true},{path:'../artifacts/gone.md',available:false}]});
  if(path.startsWith('/api/'))return reply(res,{});
  const file=path==='/'||path.endsWith('/work')?'index.html':path.slice(1);
  if(/^(vendor\/)?[\w.-]+$/.test(file)){
    try{
      const body=await readFile(join('public',file));
      res.writeHead(200,{'content-type':{'.html':'text/html','.js':'text/javascript','.css':'text/css','.webp':'image/webp','.gif':'image/gif'}[extname(file)]||'application/octet-stream'});
      return res.end(body);
    }catch{ /* 404 */ }
  }
  res.writeHead(404);res.end();
});
const sockets=new WebSocketServer({server,path:'/ws'});
sockets.on('connection',ws=>{
  const send=frame=>ws.send(JSON.stringify({v:1,...frame}));
  const models=[{provider:'codex',id:'gpt-6.3-astra'},{provider:'codex',id:'gpt-6.1-terra'}];
  ws.on('message',raw=>{
    const frame=JSON.parse(String(raw));
    if(frame.type==='list_sessions')send({type:'sessions',sessions:tasks});
    if(frame.type==='open'){
      ws.task=frame.sessionId;
      send({type:'opened',engine:'codex',sessionId:ws.task,state:{},capabilities:{models:true,stats:true,stop:true,followUp:true,commands:true}});
      send({type:'history',sessionId:ws.task,entries:ws.task==='work'?history:[{kind:'user',text:'你好'}]});
    }
    if(['get_models','get_model_catalog'].includes(frame.type))send({type:frame.type.slice(4),requestId:frame.requestId,sessionId:ws.task,engine:'codex',models,
      current:models[Number(ws.task==='chat')],thinkingLevel:'medium',thinkingLevels:['medium'],context:{preset:'272k'}});
    if(frame.type==='agent_command'&&frame.name==='goal')send({type:'agent_command_result',name:'goal',
      requestId:frame.requestId,sessionId:ws.task,text:'{"goal":null}'});
    if(frame.type==='prompt')prompts.push(frame);
  });
});
await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
let browser, page;
try{
  await mkdir(output,{recursive:true});
  browser=await chromium.launch({headless:true,executablePath:process.env.BROWSER_EXECUTABLE});
  for(const [width,height] of [[1440,900],[1280,800],[390,844],[1920,1080]]){
    page=await browser.newPage({viewport:{width,height},reducedMotion:'reduce'});
    page.setDefaultTimeout(5000);
    page.on('pageerror',e=>errors.push(e.message));
    const q=selector=>page.locator(selector);
    const shot=async name=>page.screenshot({path:join(output,name+'-'+width+'.png'),animations:'disabled'});
    const side=async()=>{if(width<=820)await q('#open-side').click();};
    const select=async id=>{await side();await q('[data-session-id="'+id+'"] .session-main').click();};
    await page.goto('http://127.0.0.1:'+server.address().port);
    await q('.login-coffee').waitFor({state:'hidden'});
    await q('#hero').waitFor();
    await q('[data-session-id="work"]').waitFor({state:'attached'});
    const fits=async selector=>{
      const rect=await q(selector).first().boundingBox();
      const viewport=page.viewportSize();
      assert(rect&&rect.x>=-1&&rect.y>=-1&&rect.y+rect.height<=viewport.height+1&&rect.x+rect.width<=viewport.width+1,selector+': '+JSON.stringify(rect));
    };
    await fits('#send');
    await shot('home');
    await q('#agent-menu-btn').click();
    await q('#agent-engine-row').click();
    await fits('#agent-engine-pane');
    await q('#agent-engine-pane .agent-option').filter({hasText:'Codex'}).click();
    await q('#agent-model-row').click();
    await q('#agent-model-pane button').filter({hasText:'gpt-6.3-astra'}).waitFor();
    await fits('#agent-model-pane');
    await shot('agent');
    await page.keyboard.press('Escape');
    assert.equal(await q('#task-engine').inputValue(),'pi');
    await q('[data-suggestion]').first().click();
    const draft=await q('#prompt').inputValue();
    assert(draft.length>0);
    await q('[data-suggestion]').first().click();
    assert.equal(await q('#prompt').inputValue(),draft);
    assert.equal(prompts.length,0);
    await side();
    await q('[data-session-filter="running"]').click();
    assert.equal(await q('.session-item').count(),2);
    await checkAccount(page);
    const rowCat='[data-session-id="mobile"] .sidebar-running-cat';
    assert.deepEqual(await q(rowCat).evaluate(el=>({
      animations:el.getAnimations({subtree:true}).length,
      frames:[...el.querySelectorAll('.cat-step')].map(path=>getComputedStyle(path).opacity)
    })),{animations:0,frames:['1','0']});
    if(width===1440){
      await page.emulateMedia({reducedMotion:'no-preference'});
      await checkCat(page,rowCat);
      await page.emulateMedia({reducedMotion:'reduce'});
    }
    await q('[data-session-filter="waiting"]').click();
    assert.equal(await q('.session-item').count(),1);
    await q('[data-session-filter="all"]').click();
    if(width===1440){
      await q('[data-session-id="notes"]').hover();
      await q('[data-session-id="notes"] .more').click();
      await page.getByRole('button',{name:'归档',exact:true}).click();
      await q('[data-session-id="notes"]').waitFor({state:'detached'});
      await q('#search-open').click();
      await q('[data-filter="archived"]').click();
      await q('.search-result-open').filter({hasText:'会议纪要模板'}).click();
      await q('.popitem').filter({hasText:'恢复对话'}).click();
      await q('[data-session-id="notes"]').waitFor();
      await q('[data-filter="all"]').click();
    }else await q('#search-open').click();
    await q('#search').fill('图标');
    await shot('search');
    await q('#search-close').click();
    assert.equal(await q('#prompt').inputValue(),draft);
    await select('work');
    await q('#thread .assistant').waitFor();
    await q('#agent-name').filter({hasText:'gpt-6.3-astra'}).waitFor();
    await q('#branch-diff').waitFor();
    await shot('work');
    const session=[...sockets.clients].find(ws=>ws.task==='work'&&ws.readyState===1);
    const notify=(cursor,event)=>session.send(JSON.stringify({v:1,type:'event',sessionId:'work',cursor,event}));
    const now=Date.now();
    notify(1,{type:'goal_updated',goal:{status:'active',objective:'完善搜索体验并核对界面布局',timeUsedSeconds:187}});
    notify(2,{type:'subagent_count',count:2,subagentsAt:now,subagents:[
      {id:'one',name:'界面检查',model:'gpt-6.3-astra',tokens:12541,startedAt:now-68500,status:'running'},
      {id:'two',name:'搜索逻辑',model:'gpt-6.1-terra',tokens:8020,startedAt:now-39600,status:'running'},
      {id:'three',name:'代码审查',model:'gpt-6.3-astra',tokens:17292,startedAt:now-157000,endedAt:now-12000,status:'completed'}
    ]});
    await q('#subagent-toggle').filter({hasText:'2 个运行中'}).waitFor();
    await q('#goal-objective').filter({hasText:'完善搜索体验'}).waitFor();
    assert.match(await q('#title').textContent(),/组件库/);
    await shot('subagents-collapsed');
    await q('#subagent-toggle').click();
    await q('#subagent-details').filter({hasText:'12,541'}).waitFor();
    await fits('#subagent-details');await fits('#goal-status');await fits('#send');
    assert.ok(await page.evaluate(()=>{
      const rect=id=>document.getElementById(id).getBoundingClientRect();
      const panel=document.getElementById('subagent-details');
      return rect('goal-status').bottom<=rect('subagent-bar').top&&rect('subagent-bar').bottom<=rect('composer-card').top
        &&panel.scrollWidth<=panel.clientWidth+1;
    }));
    await shot('subagents');
    await q('#subagent-toggle').press('Escape');
    await q('#subagent-details').waitFor({state:'hidden'});
    notify(3,{type:'subagent_count',count:0,subagents:[]});
    await q('#subagent-bar').waitFor({state:'hidden'});
    await q('#goal-status').waitFor({state:'visible'});
    notify(4,{type:'goal_updated',goal:null});
    await q('#goal-status').waitFor({state:'hidden'});
    if(width===1440){
      // The current turn may start before a refreshed session listing arrives.
      const event=(cursor,type)=>session.send(JSON.stringify({v:1,type:'event',sessionId:'work',cursor,event:{type,status:'completed'}}));
      event(5,'run_started');
      await q('#topbar-state .running-cat').waitFor();
      await q('#thread .thinking .task-cat').waitFor();
      await q('[data-session-id="work"] .sidebar-running-cat').waitFor();
      await checkAccount(page);
      await page.emulateMedia({reducedMotion:'no-preference'});
      await checkCat(page,'#topbar-state .running-cat');
      await shot('running');
      event(6,'run_completed');
      await q('#topbar-state .running-cat').waitFor({state:'detached'});
      assert.equal(await q('#thread .thinking .task-cat').count(),0);
      assert.equal(await q('[data-session-id="work"] .sidebar-running-cat').count(),0);
      await page.emulateMedia({reducedMotion:'reduce'});
    }
    if(width===390){
      await q('#header-more').click();
      await q('#branch-value').filter({hasText:'feature/icon-search'}).waitFor();
      await fits('#checkpoint-workspace');
      await page.keyboard.press('Escape');
      await page.setViewportSize({width,height:460});
      await q('#prompt').focus();
      await fits('#prompt');await fits('#send');
      await page.setViewportSize({width,height});
    }
    await side();
    await q('#search-open').click();
    await q('[data-category="messages"]').click();
    await q('#search').fill('中英文');
    await q('.search-result-open').filter({hasText:'中英文'}).click();
    await q('#thread .assistant').waitFor();
    await side();await q('#search-open').click();
    await q('[data-category="files"]').click();
    await q('#search').fill('useSearch');
    await q('.search-result-open').filter({hasText:'useSearch.ts'}).waitFor();
    await q('#search-close').click();
    await q('#prompt').fill('保留这份未发送草稿');
    await select('chat');
    await q('#agent-name').filter({hasText:'gpt-6.1-terra'}).waitFor();
    assert.equal(await q('#prompt').inputValue(),'');
    await select('work');
    await q('#thread .assistant').waitFor();
    assert.equal(await q('#prompt').inputValue(),'保留这份未发送草稿');
    await side();
    await q('#brand-menu-btn').click();
    await q('#release-status summary').filter({hasText:'Host 插件'}).click();
    const desktop=q('#release-status .plugin-versions section').first();
    await desktop.waitFor({state:'visible'});
    assert.match(await desktop.innerText(),/桌面助手 · R14\.2[\s\S]*Host 插件 0\.13\.2[\s\S]*Windows 助手包 0\.9\.4/);
    assert.ok(await desktop.evaluate(el=>el.scrollWidth<=el.clientWidth));
    await page.waitForFunction(()=>{
      const menu=document.querySelector('#brand-menu').getBoundingClientRect();
      const row=document.querySelector('#release-status .plugin-versions section').getBoundingClientRect();
      return row.top>=menu.top && row.bottom<=Math.min(menu.bottom,window.innerHeight);
    },undefined,{timeout:2000});
    if(width===1440||width===390)await q('#brand-menu').screenshot({path:join(output,'desktop-version-'+width+'.png')});
    await q('#preferences').click();
    await q('#settings-dialog [data-set-theme="white"]').click();
    assert.equal(await q('html').getAttribute('data-theme'),'white');
    if(width===1440){
      await page.emulateMedia({reducedMotion:'no-preference'});
      await checkCat(page,rowCat);
      await page.emulateMedia({reducedMotion:'reduce'});
    }
    await q('#message-density').selectOption('compact');
    await q('#send-shortcut').selectOption('mod');
    await shot('settings');
    await q('#settings-dialog [data-set-theme="dark"]').click();
    await page.keyboard.press('Escape');
    if(width===1440){
      await page.emulateMedia({reducedMotion:'no-preference'});
      await checkCat(page,rowCat);
      await checkAccount(page);
      await page.emulateMedia({reducedMotion:'reduce'});
    }
    if(width<=820&&await q('#app.side-open').count())await q('#close-side').click();
    await q('#prompt').press('End');
    await q('#prompt').press('Enter');
    assert((await q('#prompt').inputValue()).endsWith('\n'));
    assert.equal(prompts.length,0);
    await q('#files-toggle').click();
    await q('#workspace-panel').waitFor();
    await shot('dark');
    await q('#files-artifacts').click();
    await q('.artifact-row a').waitFor();
    assert.equal(await q('.artifact-row a').count(),1);
    if(width===1440){
      const download=page.waitForEvent('download');
      await q('.artifact-row a').click();
      const file=await download;
      assert.equal(file.suggestedFilename(),'report.md');
      assert.equal(await readFile(await file.path(),'utf8'),'Design report');
      assert.equal(heads,2);
    }
    await q('#files-diff').click();
    await q('#view-all-changes').click();
    await q('#diff-dialog').waitFor();
    await q('.review-file-body').first().waitFor();
    await q('.review-file-body [data-line]').first().waitFor();
    await fits('#diff-close');
    if(width>=1100){await fits('#send');await fits('#title');}
    await shot('diff');
    await q('#diff-scope').click();
    await q('#diff-scope-turn').click();
    await q('#diff-turn-status').filter({hasText:'最近一次改动'}).waitFor();
    await fits('#diff-repository');
    await q('#diff-repository').selectOption('repo-design');
    await q('#diff-content [data-line]').filter({hasText:'normalize'}).first().waitFor();
    assert.equal(await q('#diff-repository').inputValue(),'repo-design');
    await fits('#diff-close');
    await shot('recent-change');
    await q('#diff-scope').click();
    await q('#diff-scope-branch').click();
    await q('#diff-turn').waitFor({state:'hidden'});
    await q('.review-file-body [data-line]').first().waitFor();
    if(width===1440){
      for(const [index,comment] of ['统一大小写','保留输入框空格'].entries()){
        const block=q('.review-file-body').nth(index);
        await block.locator('[data-line]').first().hover();
        await block.locator('[data-utility-button]').click();
        await block.locator('.diff-comment-box textarea').fill(comment);
        await block.locator('.diff-comment-box button[type=submit]').click();
        await block.locator('.diff-comment-text').filter({hasText:comment}).waitFor();
      }
      await shot('comments');
      await q('#diff-comments-send').click();
      const message=await q('#prompt').inputValue();
      for(const part of ['保留这份未发送草稿','src/IconGrid.tsx','src/useSearch.ts','统一大小写','保留输入框空格','L1','const search = query;'])assert(message.includes(part),part);
      await q('#diff-close').click();
      if(await q('#workspace-panel').isVisible())await q('#files-close').click();
      await page.reload();
      await q('#thread .assistant').waitFor();
      assert.equal(await q('html').getAttribute('data-theme'),'dark');
      assert.equal(await q('html').getAttribute('data-density'),'compact');
      assert.equal(await q('#prompt').inputValue(),message);
    }
    assert.equal(prompts.length,0);
    evidence.push({width,height});
    await page.close();
  }
  assert.deepEqual(errors,[]);
  await writeFile(join(output,'design.json'),JSON.stringify({evidence,errors,prompts:prompts.length},null,2));
  console.log(JSON.stringify(evidence));
} catch(error){
  if(page&&!page.isClosed())await page.screenshot({path:join(output,'failure.png')});
  console.error(errors);
  throw error;
} finally{
  await browser?.close();
  for(const socket of sockets.clients)socket.terminate();
  sockets.close();server.closeAllConnections();server.close();
}
