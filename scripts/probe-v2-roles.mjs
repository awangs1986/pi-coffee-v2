// Run the compiled role selector with a loopback-only upstream and disposable entry.
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import {createServer} from 'node:http';
import {cp,mkdir,mkdtemp,readFile,rm,writeFile} from 'node:fs/promises';
import {join,resolve} from 'node:path';
import {setTimeout as wait} from 'node:timers/promises';

const root=await mkdtemp(resolve('.scratch-roles-'));
const calls=[];
const upstream=createServer(async(req,res)=>{
  for await(const chunk of req)void chunk;
  calls.push({url:req.url,key:req.headers.authorization,search:req.headers['x-api-key']});
  res.writeHead(200,{'content-type':'application/json'});
  res.end(JSON.stringify(req.url==='/search'?{organic:[]}:{data:[]}));
});
upstream.listen(0,'127.0.0.1');
await once(upstream,'listening');
const base='http://127.0.0.1:'+upstream.address().port;
async function role(name,searchOnly=false){
  const home=await mkdtemp(join(root,name));
  const log=join(home,'trace');
  await writeFile(log,'');
  const child=spawn(process.execPath,[join(root,'dist/src/main.js'),name],{
    stdio:['ignore','pipe','pipe'],env:{PATH:process.env.PATH,HOME:home,PI_OFFLINE:'1',TRACE:log,
      PI_COFFEE_WORKDIR:home,PI_COFFEE_HOST_TOKEN:'fixture',PI_COFFEE_HOST_PORT:'0',
      PI_COFFEE_WEB_BIND:'127.0.0.1',PI_COFFEE_WEB_PORT:'0',PI_COFFEE_TRANSFER_BIND:'off',
      PI_COFFEE_DEFAULT_USER:'fixture',PI_COFFEE_ALLOW_UNAUTHENTICATED:'1',PI_COFFEE_RELAY_PORT:'0',
      PI_COFFEE_UPSTREAM_KEY:searchOnly?'':'model-fixture',PI_COFFEE_UPSTREAM_URL:base+'/v1',
      PI_COFFEE_SERPER_KEY:'search-fixture',PI_COFFEE_SERPER_ENDPOINT:base+'/search',
      PI_COFFEE_RELAY_TOKENS:'client-fixture'}
  });
  let output='';
  const ended=once(child,'exit');
  for(const stream of [child.stdout,child.stderr])stream.on('data',d=>{output+=d;});
  try{
    const addresses=()=>[...output.matchAll(/^(Host|Relay|Web) (?:ws|http):\/\/127\.0\.0\.1:(\d+)/gm)];
    const expected=name==='all'?3:1;
    for(let i=0;i<300&&addresses().length<expected&&child.exitCode===null;i++)await wait(50);
    assert.equal(addresses().length,expected,name+' listeners');
    for(const [,service,port] of addresses()){
      const url='http://127.0.0.1:'+port;
      if(service==='Web'&&name==='web'){
        assert.equal((await fetch(url+'/')).status,200);
      }else assert.equal((await fetch(url+'/healthz')).status,200);
      if(service==='Host'){
        const headers={authorization:'Bearer fixture','x-pi-coffee-user':'fixture'};
        const directory=await (await fetch(url+'/api/engines/directory',{headers})).json();
        assert.equal(directory.mishuEnabled,false);
        assert.deepEqual(directory.engines.map(e=>e.id),['pi','codex']);
        assert.equal(directory.engines.find(e=>e.id==='pi').enabled,true);
        const extension=await (await fetch(url+'/api/engines/x-count',{headers})).json();
        assert.equal(extension.engine.available,false);
        assert.equal((await fetch(url+'/api/mishu',{headers})).status,503);
      }
      if(service==='Relay')await checkRelay(url,searchOnly);
    }
    assert.doesNotMatch(output,/search-fixture|model-fixture|client-fixture/);
  }finally{
    if(child.exitCode===null)child.kill('SIGTERM');
    await ended;
  }
  const trace=await readFile(log,'utf8');
  assert.equal(trace,'',name+' imported an excluded plugin');
  console.log(name,searchOnly?'search only':'', 'listeners',name==='all'?3:1,'excluded plugin imports, connections and opens 0');
}
async function checkRelay(url,searchOnly){
  const headers={authorization:'Bearer client-fixture','content-type':'application/json'};
  const before=calls.length;
  assert.equal((await fetch(url+'/v1/models')).status,401);
  assert.equal(calls.length,before);
  if(!searchOnly){
    for(const path of ['models','chat/completions','responses','responses/compact']){
      const r=await fetch(url+'/v1/'+path,{headers,...(path==='models'?{}:{method:'POST',body:'{}'})});
      assert.equal(r.status,200);
      assert.deepEqual(calls.at(-1),{url:'/v1/'+path,key:'Bearer model-fixture',search:undefined});
    }
  }else assert.ok(!(await fetch(url+'/v1/models',{headers})).ok);
  const r=await fetch(url+'/v1/search/serper',{headers,method:'POST',body:JSON.stringify({queries:['example']})});
  assert.equal(r.status,200);
  assert.deepEqual(calls.at(-1),{url:'/search',key:undefined,search:'search-fixture'});
  assert.equal(calls.length-before,searchOnly?1:5);
}
try{
  await cp('dist',join(root,'dist'),{recursive:true});
  for(const [name,source] of Object.entries({
    'x-broken':"throw Error('broken import')",
    'x-connect':"export default {id:'x-connect',name:'Broken',connect(){throw Error('fixture')}}",
    'x-count':`import {appendFileSync} from 'node:fs';
      const log=value=>appendFileSync(process.env.TRACE,value+'\\n');
      log('import');
      export default {id:'x-count',name:'Counter',connect(){
        log('connect');return {capabilities:{},probe:async()=>({available:true}),open(){log('open');throw Error('unexpected')},close(){log('close')}};
      }}`
  })){
    const entry=join(root,'dist/plugin/agents',name);
    await mkdir(entry);await writeFile(join(entry,'index.js'),source);
  }
  for(const name of ['host','web','relay','all'])await role(name);
  await role('all',true);
}finally{upstream.close();await rm(root,{recursive:true,force:true});}
