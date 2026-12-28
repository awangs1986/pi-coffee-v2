import './fixtures/mishu-windows.js';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {expect,it} from 'vitest';
import {HostServer} from '../src/host/server.js';
import {Workspaces} from '../src/host/workspaces.js';

it('does not recover existing MISHU scopes or admit MISHU requests while disabled',async()=>{
  const root=await mkdtemp(join(tmpdir(),'coffee-mishu-disabled-'));
  const workspaces=new Workspaces(join(root,'projects'));
  let recovered=false;
  const server=new HostServer({
    token:'fixture',port:0,workspaces,mishuEnabled:false,
    factory:{list:async()=>[],create:async()=>{throw Error('Unexpected Agent start');}},
    savedMishuScopes:async function*(){recovered=true;yield undefined;},
  });
  try{
    await server.start();
    const base='http://127.0.0.1:'+server.address().port;
    const options={method:'POST',headers:{authorization:'Bearer fixture','content-type':'application/json'},body:'{}'};
    for(const path of ['/api/mishu','/api/mishu/runtime']){
      const response=await fetch(base+path,options);
      expect(response.status).toBe(503);
      expect(await response.json()).toEqual({error:'MISHU is disabled on this Host'});
    }
    expect(recovered).toBe(false);
    expect(await server.mishuRuntime(undefined,'saved')).toEqual({extensions:[],env:{}});
  }finally{await server.close();await rm(root,{recursive:true,force:true});}
});
