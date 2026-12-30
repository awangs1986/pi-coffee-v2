// Real Chromium + real app.js + synthetic HTTP/WS. No native CLI or model call.
// Run after npm run build; set BROWSER_EXECUTABLE for an installed Chromium.
import {createServer} from 'node:http';
import {createHash} from 'node:crypto';
import {isDeepStrictEqual} from 'node:util';
import {once} from 'node:events';
import {readFile,mkdir,writeFile} from 'node:fs/promises';
import {resolve,extname,join} from 'node:path';
import {tmpdir} from 'node:os';
import {WebSocketServer} from 'ws';
import {chromium} from 'playwright';
const root=resolve('public'),tasks=['a','b','c'].map(id=>({id,name:'Synthetic '+id,engine:'codex',workspaceKind:'project',createdAt:'2026-10-06T00:00:00Z'}));
const models=new Map([['a','gpt-6.1-sol'],['b','gpt-6-luna']]);
const heldAuth=new Set(),heldWorkspace=new Set(),mutations=[],frames=[],prepareCalls=[],uploadCalls=[],promptCalls=[],heldUploads=[];
const preparedUploads=new Map();let holdUploads=false;
const associations=[],resumes=[];
const temporaryRequests=[];
let photoMode=false,holdPhoto;
let plainMode=false;
const relation='184f2054-0161-4fb5-bb28-67224377400c';
let maintenance=false,holdAuth=false,holdWorkspace=false,holdModels=false;
const reply=(res,data)=>{res.writeHead(200,{'Content-Type':'application/json','Cache-Control':'no-store'});res.end(JSON.stringify(data));};
const identity={auth:true,user:'synthetic-model-preview-user'};
const server=createServer(async(req,res)=>{
  const path=new URL(req.url,'http://localhost').pathname;
  if(path==='/api/maintenance'){reply(res,maintenance?{blocked:true,error:'host_maintenance'}:{blocked:false});return;}
  if(path==='/auth/me'){res.setHeader('X-PI-Coffee-Maintenance','1');if(holdAuth){heldAuth.add(res);return;}reply(res,identity);return;}
  if(path==='/api/me'){reply(res,null);return;}
  if(path==='/api/engines'){reply(res,{engines:[{id:'codex',available:true}]});return;}
  if(path==='/api/workspace'){let raw='';for await(const chunk of req)raw+=chunk;const body=raw?JSON.parse(raw):{};if(body.action==='files'){reply(res,{url:'http://127.0.0.1:'+server.address().port,sessionId:body.id,scope:'synthetic-'+body.id,token:'fixture',maxFileBytes:256*1024*1024});return;}if(body.action==='changes'){reply(res,{state:'local',files:[]});return;}if(body.action==='grant'){res.writeHead(404);res.end('{}');return;}if(holdWorkspace){heldWorkspace.add(res);return;}reply(res,{projects:[],conversations:tasks,sidebar:{assignments:{},collapsed:[]},...(photoMode?{capabilities:{sshmeResume:true,sshmePlainInput:plainMode,workConnections:true},sshmeActive:['b']}:{})});return;}
  if(photoMode&&path==='/api/runners'&&req.method==='POST'){
    const chunks=[];for await(const c of req)chunks.push(c);
    const data=Buffer.concat(chunks),body=JSON.parse(data.toString());
    if(body.action==='connection_settings'&&body.conversationId==='a'){
      reply(res,{connections:[],editToken:'fixture-edit',scopes:['conversation','project','account']});return;
    }
    if(body.action!=='temporary'||body.conversationId!=='a'){res.writeHead(400);res.end('{}');return;}
    const requestId='web-temporary-00000000-0000-4000-8000-000000000001';
    temporaryRequests.push({requestId,body,bytes:data.length});
    reply(res,{requestId,targets:['T1'],retention:'once'});return;
  }
  if(photoMode&&path==='/api/sshme'){
    const chunks=[];for await(const c of req)chunks.push(c);
    const raw=Buffer.concat(chunks),body=JSON.parse(raw.toString());
    if(body.conversationId==='b'&&body.action==='resume_sshme'){
      resumes.push(body);
      reply(res,{active:true,id:'personal',multiResource:true,relation,continuation:'fixture-page',expiresInMs:plainMode?1:600000});return;
    }
    if(body.conversationId==='b'&&body.action==='associate'&&body.id==='personal'&&body.continuation==='fixture-page'){
      const requestId='web-sshme-continue-photos-'+associations.length;
      associations.push({requestId,body,bytes:raw.length,uploaded:uploadCalls.length});
      reply(res,{requestId});return;
    }
    res.writeHead(409);res.end('{}');return;
  }
  if(path==='/api/localsend/v2/prepare-upload'){
    let raw='';for await(const c of req)raw+=c;const body=JSON.parse(raw),scope=new URL(req.url,'http://fixture').searchParams.get('scope');
    const id='upload-'+prepareCalls.length;prepareCalls.push({scope,names:Object.values(body.files).map(f=>f.fileName)});preparedUploads.set(id,{scope,files:body.files});
    reply(res,{sessionId:id,files:Object.fromEntries(Object.keys(body.files).map(k=>[k,'fixture-upload']))});return;
  }
  if(path==='/api/localsend/v2/upload'){
    const url=new URL(req.url,'http://fixture'),uploadId=url.searchParams.get('sessionId'),prepared=preparedUploads.get(uploadId),file=prepared.files[url.searchParams.get('fileId')];
    const digest=createHash('sha256');let bytes=0;for await(const chunk of req){bytes+=chunk.length;digest.update(chunk);}
    const body={path:'../attachments/'+file.fileName,sha256:digest.digest('hex')};
    uploadCalls.push({scope:prepared.scope,name:file.fileName,bytes,uploadId,...body});
    if(holdUploads||holdPhoto===file.fileName){heldUploads.push({res,body});server.emit('fixture-upload');return;}reply(res,body);return;
  }
  if(path.startsWith('/api/')){res.writeHead(404);res.end('{}');return;}
  const file=path==='/'||path.startsWith('/conversations/')?'index.html':path.slice(1);
  if(!/^[\w.-]+$/.test(file)){res.writeHead(404);res.end();return;}
  try{const body=await readFile(join(root,file));res.writeHead(200,{'Content-Type':{'.html':'text/html','.js':'text/javascript','.css':'text/css','.svg':'image/svg+xml'}[extname(file)]||'application/octet-stream'});res.end(body);}catch{res.writeHead(404);res.end();}
});
const wsServer=new WebSocketServer({server,path:'/ws'});
const modelFrame=id=>({v:1,type:'models',models:[{provider:'codex',id:models.get(id)}],current:{provider:'codex',id:models.get(id)},thinkingLevel:'medium',thinkingLevels:['medium']});
wsServer.on('connection',ws=>{ws.user=identity.user;ws.on('message',raw=>{
  const f=JSON.parse(String(raw));frames.push({type:f.type,sessionId:f.sessionId});if(f.type.startsWith('set_'))mutations.push(f.type);
  if(f.type==='list_sessions')ws.send(JSON.stringify({v:1,type:'sessions',sessions:tasks}));
  if(f.type==='open'){
    ws.taskId=f.sessionId;
    ws.send(JSON.stringify({v:1,type:'opened',engine:'codex',sessionId:f.sessionId,capabilities:{models:true,tools:true,stop:true,images:true},state:{isStreaming:false}}));
    ws.send(JSON.stringify({v:1,type:'history',sessionId:f.sessionId,entries:[{kind:'user',text:'Synthetic history '+f.sessionId}]}));
  }
  if(f.type==='ping')ws.send(JSON.stringify({v:1,type:'pong',nonce:f.nonce}));
  if(f.type==='prompt'){promptCalls.push({user:ws.user,taskId:ws.taskId,text:f.text,imageCount:f.images?.length||0,frame:f,bytes:raw.length});ws.send(JSON.stringify(f.text.startsWith('检查多张图片 rejected')?
    {v:1,type:'error',code:'operation_failed',message:'fixture refusal',requestId:f.requestId}:
    {v:1,type:'ack',operation:'prompt',requestId:f.requestId}));server.emit('fixture-prompt');}
  if(f.type==='get_models'&&models.has(ws.taskId)&&!holdModels)ws.send(JSON.stringify({...modelFrame(ws.taskId),requestId:f.requestId}));
});});
await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
let browser;
// Distinct real PNGs below the individual re-encode threshold. Even six
// originals overflow a message, before counting JSON and Base64 overhead.
async function syntheticPhotos(page,size=256,count=9){
  const encoded=await page.evaluate(({size,count})=>{
    const canvas=document.createElement('canvas');canvas.width=canvas.height=size;
    const ctx=canvas.getContext('2d'),pixels=ctx.createImageData(size,size);
    let seed=1;
    return Array.from({length:count},(_,index)=>{
      for(let i=0;i<pixels.data.length;i++){
        if(i%4===3){pixels.data[i]=255;continue;}
        seed=(Math.imul(seed,1664525)+1013904223)>>>0;
        pixels.data[i]=seed>>>24;
      }
      ctx.putImageData(pixels,0,0);
      // A solid corner survives JPEG conversion and identifies image order.
      ctx.fillStyle='rgb('+20*(index+1)+',100,100)';ctx.fillRect(0,0,size/8,size/8);
      return canvas.toDataURL('image/png').split(',')[1];
    });
  },{size,count});
  return encoded.map((data,i)=>({name:'photo-'+(i+1)+'.png',mimeType:'image/png',buffer:Buffer.from(data,'base64')}));
}

async function photoBatch(base,scenario,photos,errors){
  const edit=scenario==='edited',personal=scenario==='sshme'||scenario==='rejected'||edit,task=personal?'b':'a';
  const page=await browser.newPage({viewport:{width:1280,height:800}});
  page.setDefaultTimeout(12000);
  page.on('pageerror',error=>errors.push(error.stack||error.message));
  const before={uploads:uploadCalls.length,prepares:prepareCalls.length,prompts:promptCalls.length,
    resumes:resumes.length,associations:associations.length};
  const previews=Math.min(8,photos.length);
  const inputBytes=photos.slice(0,previews).reduce((sum,p)=>sum+p.buffer.length,0);
  if(scenario==='large'){
    if(photos.some(p=>p.buffer.length<=4*1024*1024))throw Error('Large photos must exceed the legacy cutoff');
  }else if(inputBytes<=1024*1024||photos.some(p=>p.buffer.length>600*1024))throw Error('Invalid multi-photo fixture');
  try{
    await page.goto(base);
    await page.locator('#session-list [data-session-id="'+task+'"]').click();
    await page.waitForFunction(model=>document.querySelector('#agent-name')?.textContent===model,models.get(task));
    if(personal)await page.locator('#sshme-session-state').filter({hasText:'连续协助'}).waitFor({state:'attached'});
    const prompt=page.locator('#prompt'),send=page.locator('#send');
    const sendAndObserve=async event=>{
      const signal=AbortSignal.timeout(15000);
      try{await Promise.all([once(server,event,{signal}),send.click()]);}
      catch(error){
        throw Error(scenario+' '+event+' not received. Uploads: '+(uploadCalls.length-before.uploads)+
          ', associations: '+(associations.length-before.associations)+', temporary: '+temporaryRequests.length+', prompts: '+(promptCalls.length-before.prompts),{cause:error});
      }
    };
    const marker='synthetic-once-'+scenario;
    const count=temporaryRequests.length;
    let text=['temporary','plain-endpoint'].includes(scenario)?'在 tester@sample.invalid 运行测试并检查图片':'检查多张图片 '+scenario;
    await prompt.fill(text);
    if(scenario==='temporary'){
      await page.locator('#work-ssh-btn').evaluate(button=>button.click());
      await page.locator('#work-ssh-scope').selectOption('once');
      await page.locator('#work-ssh-host').fill('sample.invalid');
      await page.locator('#work-ssh-username').fill('tester');
      await page.locator('#work-ssh-password').fill(marker);
      await page.locator('#work-ssh-save').click();
      await page.locator('#work-ssh-dialog').waitFor({state:'hidden'});
      if(await prompt.inputValue()!==text)throw Error('Private login changed the draft');
    }
    if(scenario==='ordinary'){
      // The first paste can still be decoding when a second batch arrives.
      await page.evaluate(()=>{
        const read=FileReader.prototype.readAsDataURL;
        FileReader.prototype.readAsDataURL=function(file){
          if(file.name==='photo-1.png'&&!window.releaseFirstPhoto)window.releaseFirstPhoto=()=>read.call(this,file);
          else read.call(this,file);
        };
      });
      await page.locator('#file').setInputFiles(photos.slice(0,1));
      await page.waitForFunction(()=>!!window.releaseFirstPhoto);
      await page.locator('#file').setInputFiles(photos.slice(1));
      await page.evaluate(()=>window.releaseFirstPhoto());
    }else await page.locator('#file').setInputFiles(photos);
    await page.waitForFunction(n=>document.querySelectorAll('#attachments .attachment img').length===n&&!document.querySelector('#send').disabled,previews);
    if(edit){
      holdPhoto=photos[0].name;
      await sendAndObserve('fixture-upload');
      text+=' edited while uploading';await prompt.fill(text);
      const item=heldUploads.pop();holdPhoto=undefined;reply(item.res,item.body);
      await page.waitForFunction(()=>!document.querySelector('#send').disabled);
      if(await prompt.inputValue()!==text||associations.length!==before.associations||promptCalls.length!==before.prompts)
        throw Error('An edited photo request was dispatched or overwritten without confirmation');
    }
    await sendAndObserve('fixture-prompt');
    const sent=promptCalls[before.prompts],images=sent.frame.images??[];
    if(scenario==='temporary'){
      const check=temporaryRequests[count],login=check?.body.targets?.[0];
      if(temporaryRequests.length!==count+1||check.requestId!==sent.frame.requestId||
         check.body.retention!=='once'||check.body.targets?.length!==1||
         login?.host!=='sample.invalid'||login.username!=='tester'||login.password!==marker||
         sent.text.includes('target=T1')||JSON.stringify(sent.frame).includes(marker)||check.body.text!==sent.text||
         !isDeepStrictEqual(check.body.images,images)||check.bytes>1024*1024)
        throw Error('Temporary runner input differs from the final image message');
    }else if(temporaryRequests.length!==count||sent.frame.requestId.startsWith('web-temporary-')||sent.text.includes('target=T1')){
      throw Error('Ordinary photo message created a temporary login');
    }
    if(sent.taskId!==task||sent.user!==identity.user||sent.bytes>1024*1024||images.length!==previews||
       !sent.text.startsWith(text)||new Set(images.map(i=>i.data)).size!==previews)
      throw Error('Wrong task, text, preview count or frame budget for '+scenario);
    await page.evaluate(async batch=>{
      const canvas=document.createElement('canvas');canvas.width=canvas.height=1;
      const ctx=canvas.getContext('2d',{willReadFrequently:true});
      for(const [index,item] of batch.entries()){
        const img=new Image();img.src='data:'+item.mimeType+';base64,'+item.data;
        await img.decode();
        if(!img.naturalWidth||!img.naturalHeight)throw Error('Empty inline preview');
        if(img.naturalWidth===1)continue; // Unmodified one-pixel original.
        ctx.drawImage(img,Math.floor(img.naturalWidth/16),Math.floor(img.naturalHeight/16),1,1,0,0,1,1);
        if(Math.abs(ctx.getImageData(0,0,1,1).data[0]-20*(index+1))>8)throw Error('Image order changed');
      }
    },images);
    const uploads=uploadCalls.slice(before.uploads),referenced=[];
    for(const [i,file] of photos.entries()){
      const original=uploads.find(u=>u.name===file.name);
      if(!original||original.scope!=='synthetic-'+task||original.bytes!==file.buffer.length||
        original.sha256!==createHash('sha256').update(file.buffer).digest('hex'))
        throw Error('Original did not arrive intact at its task: '+file.name);
      if(i>=previews||images[i].data!==file.buffer.toString('base64')){
        if(!sent.text.includes(original.path))throw Error('Original missing from manifest: '+file.name);
      }else if(sent.text.includes(original.path))throw Error('Unchanged inline image listed twice: '+file.name);
      if(sent.text.includes(original.path))referenced.push(original);
    }
    if(!referenced.length||uploadCalls.length-before.uploads!==photos.length||prepareCalls.length-before.prepares!==1||
      promptCalls.length-before.prompts!==1||associations.length-before.associations!==(personal?1:0))
      throw Error('Duplicate or missing multi-photo submission for '+scenario);
    if(personal){
      const {body,bytes,requestId,uploaded}=associations[before.associations];
      if(resumes.length===before.resumes||uploaded!==before.uploads+photos.length||bytes>1024*1024||
        sent.frame.requestId!==requestId||body.request!==text||sent.text!==text+body.manifest||
        !isDeepStrictEqual(body.images,images)||body.files?.length!==referenced.length||
        !referenced.every(u=>body.files.some(f=>f.path===u.path&&f.size===u.bytes&&f.uploadId===u.uploadId&&f.sha256===u.sha256)))
        throw Error('SSHME proof was not bound to the final uploaded originals, previews and request');
    }
    if(scenario==='rejected'){
      await page.getByRole('button',{name:'恢复到输入框'}).click();
      await page.waitForFunction(()=>document.querySelectorAll('#attachments .attachment img').length===8&&
        document.querySelector('#attachments .upload-name')?.textContent==='photo-9.png'&&!document.querySelector('#send').disabled);
      if(await prompt.inputValue()!==text||promptCalls.length!==before.prompts+1||uploadCalls.length!==before.uploads+photos.length)
        throw Error('Recovery lost the original draft or repeated an unconfirmed submission');
    }
    return {scenario,originals:photos.length,inputBytes,previews,referenced:referenced.length,frameBytes:sent.bytes};
  }finally{holdPhoto=undefined;await page.close();}
}
// A trusted click performs native form submission. dispatchEvent('submit')
// does not reproduce Chromium's guard against nested requestSubmit().
async function plainTextProbe(base){
  photoMode=true;plainMode=true;
  const results=[];
  for(const action of ['click','double','enter','switch']){
    const page=await browser.newPage({viewport:{width:1280,height:800}});
    const errors=[];page.on('pageerror',error=>errors.push(error.message));
    try{
      page.setDefaultTimeout(5000);
      await page.goto(base);
      await page.locator('#session-list [data-session-id="b"]').click();
      await page.locator('#sshme-session-state').filter({hasText:'连续协助'}).waitFor({state:'visible'});
      const prompt=page.locator('#prompt'),send=page.locator('#send');
      const before=promptCalls.length,previous=resumes.length+associations.length;
      await prompt.fill('HI');
      if(action==='switch'){
        await page.evaluate(()=>{
          document.querySelector('#send').click();
          document.querySelector('#session-list [data-session-id="a"]').click();
        });
        await page.waitForFunction(()=>document.querySelector('#agent-name')?.textContent==='gpt-6.1-sol');
      }else{
        const receipt=once(server,'fixture-prompt',{signal:AbortSignal.timeout(3500)});
        try{
          await Promise.all([receipt,action==='double'?send.dblclick():action==='enter'?prompt.press('Enter'):send.click()]);
        }catch{
          throw Error(action+' produced '+(promptCalls.length-before)+' WS prompts. '+await page.locator('#toast').textContent());
        }
      }
      await page.evaluate(()=>new Promise(done=>requestAnimationFrame(()=>requestAnimationFrame(done))));
      const sent=promptCalls.slice(before),expected=action==='switch'?0:1;
      if(sent.length!==expected||sent.some(p=>p.taskId!=='b'||p.text!=='HI'||p.frame.sshmeRelation!==relation||
        p.frame.requestId.startsWith('web-sshme-')||JSON.stringify(p.frame).includes('fixture-page'))||
        action!=='switch'&&(await prompt.inputValue()||resumes.length+associations.length!==previous)||errors.length)
        throw Error(action+' sent '+sent.length+' prompts to '+sent.map(p=>p.taskId)+'; errors='+JSON.stringify(errors));
      results.push({action,prompts:sent.length});
    }finally{await page.close();}
  }
  return results;
}
const evidence=process.env.EVIDENCE_DIR||join(tmpdir(),'coffee-attachment-draft-probe-'+Date.now());await mkdir(evidence,{recursive:true});
async function probe(){
  browser=await chromium.launch({headless:true,...(process.env.BROWSER_EXECUTABLE?{executablePath:process.env.BROWSER_EXECUTABLE}:{})});
  const base='http://127.0.0.1:'+server.address().port;
  if(process.argv.includes('--plain-sshme')){
    console.log(JSON.stringify({pass:true,plainWork:await plainTextProbe(base)}));
    return;
  }
  const page=await browser.newPage({viewport:{width:1280,height:800}}),errors=[];page.on('pageerror',error=>errors.push(error.stack||error.message));
  const expectModel=async id=>{try{await page.waitForFunction(expected=>document.querySelector('#agent-name')?.textContent===expected,id,{timeout:5000});}catch{throw Error(JSON.stringify({expected:id,actual:await page.locator('#agent-name').textContent(),path:new URL(page.url()).pathname,frames:frames.slice(-20),errors}));}};
  await page.addInitScript(()=>{
    const read=FileReader.prototype.readAsDataURL;window.fixtureReads=[];
    const NativeSocket=window.WebSocket;window.fixtureHistories=[];
    window.WebSocket=class extends NativeSocket{constructor(...args){super(...args);this.addEventListener('message',event=>{const frame=JSON.parse(event.data);if(frame.type==='history')window.fixtureHistories.push({user:document.querySelector('#user-name')?.textContent,id:frame.sessionId});});}};
    FileReader.prototype.readAsDataURL=function(file){if(file.name==='late.png')window.fixtureReads.push(()=>read.call(this,file));else read.call(this,file);};
    window.releaseFixtureReads=()=>{for(const read of window.fixtureReads.splice(0))read();};
  });
  await page.goto(base);await page.locator('#session-list [data-session-id="a"]').click();await expectModel('gpt-6.1-sol');
  await page.locator('#prompt').fill('Synthetic draft A');
  await page.locator('#file').setInputFiles({name:'draft-a.txt',mimeType:'text/plain',buffer:Buffer.from('Synthetic attachment A')});
  await page.locator('#attachments .upload-name').filter({hasText:'draft-a.txt'}).waitFor();
  await page.evaluate(()=>{window.originalDocument=document;});
  maintenance=true;
  await page.locator('#conn-banner').filter({hasText:'维护'}).waitFor({timeout:10000});
  if(!await page.locator('#send').isDisabled()||await page.locator('#prompt').inputValue()!=='Synthetic draft A')
    throw Error('Maintenance lost the draft or left Send enabled');
  await page.locator('#prompt').fill('Editing while offline');
  await page.locator('#prompt').press('Enter');
  const preserved=await page.evaluate(()=>window.originalDocument===document&&
    document.querySelector('#thread').textContent.includes('Synthetic history a')&&
    document.querySelector('#prompt').value==='Editing while offline'&&
    document.querySelector('#attachments .upload-name')?.textContent==='draft-a.txt'&&
    !document.querySelector('#conn-banner a'));
  if(!preserved||prepareCalls.length||uploadCalls.length||promptCalls.length)
    throw Error('Maintenance replaced the page, lost a draft or sent unsubmitted work');
  maintenance=false;
  await page.waitForFunction(()=>!document.querySelector('#send').disabled);
  if(await page.locator('#prompt').inputValue()!=='Editing while offline'||!await page.evaluate(()=>window.originalDocument===document))
    throw Error('Maintenance recovery lost the edited draft or navigated away');
  await page.locator('#prompt').fill('Synthetic draft A');
  const beforeSend=frames.filter(f=>['prompt','steer','follow_up'].includes(f.type)).length;
  const switched=await page.evaluate(()=>{document.querySelector('#session-list [data-session-id="b"]').click();return {names:[...document.querySelectorAll('#attachments .upload-name')].map(n=>n.textContent),hidden:document.querySelector('#attachments').classList.contains('hidden')};});
  await expectModel('gpt-6-luna');
  await page.locator('#session-list [data-session-id="a"]').click();await expectModel('gpt-6.1-sol');
  const restored=await page.evaluate(()=>({text:document.querySelector('#prompt').value,names:[...document.querySelectorAll('#attachments .upload-name')].map(n=>n.textContent),hidden:document.querySelector('#attachments').classList.contains('hidden')}));
  const result={pass:!switched.names.length&&restored.names.includes('draft-a.txt')&&restored.text==='Synthetic draft A'&&beforeSend===0,switched,restored,beforeSend,errors};
  await writeFile(join(evidence,'result.json'),JSON.stringify(result,null,2));console.log(JSON.stringify(result));
  if(!result.pass)throw Error('Unsent attachment crossed conversations or disappeared on return');
  const clearRail=async()=>{while(await page.locator('#attachments .attachment-remove').count())await page.locator('#attachments .attachment-remove').first().click();};
  await clearRail();
  const png=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=','base64');
  await page.locator('#file').setInputFiles({name:'late.png',mimeType:'image/png',buffer:png});
  await page.waitForFunction(()=>window.fixtureReads?.length===1);
  await page.locator('#session-list [data-session-id="b"]').click();await expectModel('gpt-6-luna');
  await page.locator('#file').setInputFiles({name:'b.txt',mimeType:'text/plain',buffer:Buffer.from('B only')});
  await page.locator('#session-list [data-session-id="a"]').click();await expectModel('gpt-6.1-sol');
  if(!await page.locator('#send').isDisabled())throw Error('Send unlocked before restored image decoding finished');
  await page.evaluate(()=>window.releaseFixtureReads());
  await page.locator('#attachments .attachment img').waitFor();
  if(await page.locator('#attachments .attachment img').count()!==1||await page.locator('#attachments .upload-name').count()!==0)throw Error('Late restored image decoded twice or lost its original');
  await page.locator('#session-list [data-session-id="b"]').click();await expectModel('gpt-6-luna');
  if(await page.locator('#attachments .attachment img').count()!==0||await page.locator('#attachments .upload-name').textContent()!=='b.txt')throw Error('Image callback changed another conversation');
  if(prepareCalls.length||uploadCalls.length||promptCalls.length)throw Error('Unsent drafts caused a transfer or model prompt');
  await page.locator('#session-list [data-session-id="a"]').click();await expectModel('gpt-6.1-sol');await clearRail();await page.evaluate(()=>window.releaseFixtureReads());
  await page.locator('#file').setInputFiles({name:'pending.txt',mimeType:'text/plain',buffer:Buffer.from('Synthetic cancelled upload')});
  await page.locator('#prompt').fill('Synthetic upload A');holdUploads=true;
  const upload=once(server,'fixture-upload',{signal:AbortSignal.timeout(5000)});await page.locator('#send').click();await upload;
  await page.locator('#session-list [data-session-id="b"]').click();await expectModel('gpt-6-luna');
  if(await page.locator('#attachments .upload-name').textContent()!=='b.txt')throw Error('Pending upload contaminated B');
  for(const item of heldUploads.splice(0))item.res.end(JSON.stringify(item.body));holdUploads=false;
  await page.locator('#session-list [data-session-id="a"]').click();await expectModel('gpt-6.1-sol');
  if(await page.locator('#attachments .upload-name').textContent()!=='pending.txt'||await page.locator('#prompt').inputValue()!=='Synthetic upload A')throw Error('Abandoned upload did not restore its original draft');
  if(promptCalls.length!==0||uploadCalls.length!==1)throw Error('Returning replayed the abandoned send automatically');
  const received=once(server,'fixture-prompt',{signal:AbortSignal.timeout(5000)});await page.locator('#send').click();await received;
  if(promptCalls.length!==1||promptCalls[0].taskId!=='a'||uploadCalls.some(c=>c.scope!=='synthetic-a'))throw Error('Explicit send reached the wrong task or scope');
  await page.locator('#session-list [data-session-id="b"]').click();await expectModel('gpt-6-luna');await page.locator('#session-list [data-session-id="a"]').click();await expectModel('gpt-6.1-sol');
  if(await page.locator('#attachments .attachment-remove').count()!==0)throw Error('Accepted attachment reappeared in draft');
  const previousPrompts=promptCalls.length;
  await page.locator('#file').setInputFiles({name:'identity.png',mimeType:'image/png',buffer:png});
  await page.locator('#attachments .attachment img').waitFor();await page.locator('#prompt').fill('Synthetic account-private upload');holdUploads=true;
  const accountUpload=once(server,'fixture-upload',{signal:AbortSignal.timeout(5000)});await page.locator('#send').click();await accountUpload;
  identity.user='synthetic-next-account';
  await page.evaluate(()=>{localStorage.setItem('pi-coffee.active.v2:synthetic-next-account','b');window.dispatchEvent(new StorageEvent('storage',{key:'pi-coffee.preview-clear.v1',newValue:'cache:synthetic-account-change'}));});
  await page.waitForFunction(()=>window.fixtureHistories?.some(h=>h.user==='synthetic-next-account'&&h.id==='a'));
  await page.evaluate(()=>new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve))));
  if(promptCalls.length!==previousPrompts)throw Error('Pending attachment Send leaked into a different authenticated account');
  if(await page.locator('#attachments .attachment-remove').count()||await page.locator('#prompt').inputValue())throw Error('Old account retained composer draft');
  const photos=await syntheticPhotos(page),large=await syntheticPhotos(page,1280,2);
  await page.close();holdUploads=false;photoMode=true;
  const batches=[];
  for(const scenario of ['ordinary','sshme','edited','large','plain-endpoint','temporary','rejected']){
    const input=scenario==='ordinary'||scenario==='rejected'?photos:scenario==='large'?large:photos.slice(0,6);
    if(scenario==='edited')input.push({name:'unchanged.png',mimeType:'image/png',buffer:png});
    batches.push(await photoBatch(base,scenario,input,errors));
  }
  const acceptance={pass:true,immediateSwitch:true,returnRestore:true,lateImageDecode:true,otherDraftPreserved:true,noPreSendSideEffects:true,abandonedUploadRestored:true,noAutomaticReplay:true,explicitSendOwned:true,sentDraftCleared:true,accountChangeDropsPendingSend:true,batches,errors};
  acceptance.plainWork=await plainTextProbe(base);
  if(errors.length)throw Error(JSON.stringify(errors));console.log(JSON.stringify(acceptance));await writeFile(join(evidence,'acceptance.json'),JSON.stringify(acceptance,null,2));
}
try{await probe();}finally{
  await browser?.close();for(const ws of wsServer.clients)ws.terminate();await new Promise(resolve=>wsServer.close(resolve));
  for(const item of heldUploads)item.res.destroy();for(const res of [...heldAuth,...heldWorkspace])res.destroy();server.closeAllConnections();await new Promise(resolve=>server.close(resolve));
}
