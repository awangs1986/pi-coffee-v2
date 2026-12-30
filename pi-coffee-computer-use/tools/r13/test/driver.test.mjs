import test from 'node:test';
import assert from 'node:assert/strict';
import {openDriver} from '../device/driver.mjs';
const program=version=>({command:process.execPath,args:['--input-type=module','-e',`
 import {createInterface} from 'node:readline';
 for await(const line of createInterface({input:process.stdin})){
  const m=JSON.parse(line);
  if(m.id===undefined)continue;
  const result=m.method==='initialize'?{serverInfo:{name:'cua-driver',version:'${version}'}}:
    m.method==='tools/list'?{tools:['get_window_state','list_windows','click','set_value'].map(name=>({name}))}:
    {structuredContent:{pid:1},content:[{type:'image',data:'aQ==',mimeType:'image/png'}]};
  console.log(JSON.stringify({jsonrpc:'2.0',id:m.id,result}));
 }`],env:process.env});
test('an incompatible driver never receives a call; a valid one returns both control data and pixels',async()=>{
 await assert.rejects(openDriver(program('0.1.0')),/version_mismatch/);
 const d=await openDriver(program('0.84.1'));
 try{
  assert.deepEqual(await d.call('get_window_state',{pid:1}),{pid:1,image:{data:'aQ==',mimeType:'image/png'}});
  await assert.rejects(d.call('run_script',{}),/unsupported_tool/);
 }finally{assert.equal(await d.close(),true)}
});
