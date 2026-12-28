import {it, expect} from 'vitest';
import {mkdir, mkdtemp, readFile, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {NativeAgentFactory} from '../src/host/native/factory.js';
import {HostServer} from '../src/host/server.js';
import {Workspaces} from '../src/host/workspaces.js';
import {NativeWriterCustody} from '../src/host/native-custody.js';

it('engine retry distinguishes an unsafe writer lock from an absent CLI without revealing its path',async()=>{
  const root=await mkdtemp(join(tmpdir(),'coffee-ready-'));
  const workspaces=new Workspaces(join(root,'projects'));
  const executable=join(root,'synthetic-cli');
  const custody=new NativeWriterCustody(join(root,'writers'),{lock:join(root,'writers.lock'),allowUnused:true});
  const pi={list:async()=>[],delete:async()=>false,create:async()=>{throw Error('A probe must not start a turn');}};
  const factory=new NativeAgentFactory({workspaces,pi,commandCustody:custody,codex:{command:executable}});
  const absent=new NativeAgentFactory({workspaces,pi,codex:{command:join(root,'missing-cli')}});
  const host=new HostServer({port:0,token:'fixture',requireUser:true,factory,
    scopeForUser:user=>({factory:user==='alice'?factory:absent,workspaces})});
  try {
    await mkdir(workspaces.root,{recursive:true,mode:0o700});
    await writeFile(executable,'#!/bin/sh\nif [ "$1" = "--version" ]; then echo "codex-cli 0.177.3"; fi\n',{mode:0o700});
    await host.start();
    async function retry(scope:string){
      const res=await fetch('http://127.0.0.1:'+host.address().port+'/api/engines/codex/retry',{
        headers:{authorization:'Bearer fixture','x-pi-coffee-user':scope,'x-pi-coffee-actor':scope}});
      expect(res.status).toBe(200);
      const {engine}=await res.json();
      expect(JSON.stringify(engine)).not.toContain(root);
      return engine;
    }
    expect(await retry('alice')).toMatchObject({status:'ready'});
    // Simulate a remount in this disposable group only. Neither a successful
    // --version elsewhere nor a second retry may authorize a new writer.
    const record=join(root,'writers','group-lock.json');
    const prior=JSON.parse(await readFile(record,'utf8'));
    await writeFile(record,JSON.stringify({...prior,dev:prior.dev+16,parentDev:prior.parentDev+16}));
    for(let attempt=0;attempt<2;attempt++){
      expect(await retry('alice')).toMatchObject({
        available:false,status:'unavailable',reasonCode:'source_group_lock_changed',reason:expect.stringMatching(/lock/i)
      });
    }
    expect(await retry('bob')).toMatchObject({available:false,reasonCode:'native_executable_missing'});
    await writeFile(record,JSON.stringify(prior));
    expect(await retry('alice')).toMatchObject({status:'ready'});
  }finally{
    await host.close();
    await rm(root,{recursive:true,force:true});
  }
},30000);

it('classifies missing, denied, timed-out and unsupported executables even with supervised launches',async()=>{
  const root=await mkdtemp(join(tmpdir(),'coffee-exec-'));
  try{
    const workspaces=new Workspaces(join(root,'work'));
    await mkdir(workspaces.root,{recursive:true,mode:0o700});
    const pi={list:async()=>[],delete:async()=>false,create:async()=>{throw Error('unexpected turn');}};
    for(const [name,body,reasonCode] of [
      ['missing',null,'native_executable_missing'],
      ['denied','exit 0','native_executable_denied'],
      ['slow','exec sleep 8','native_probe_timeout'],
      ['unsupported','echo codex-cli 99.99.99','native_version_unsupported'],
      ['untrusted','echo "sensitive output $0"','native_version_unsupported'],
    ] as const){
      const file=join(root,name);
      if(body)await writeFile(file,'#!/bin/sh\n'+body+'\n',{mode:name==='denied'?0o600:0o700});
      const commandCustody=new NativeWriterCustody(join(root,name+'-writers'),{lock:join(root,name+'.lock'),allowUnused:true});
      const factory=new NativeAgentFactory({workspaces,pi,codex:{command:file},commandCustody});
      try{
        const observed=await factory.engineAvailability('codex',true);
        expect(observed).toMatchObject({available:false,reasonCode});
      if(name==='untrusted')expect(observed.version).toBeUndefined();
        expect(JSON.stringify(observed)).not.toContain(root);
        expect((await commandCustody.state()).state).toBe('quiescent');
      }finally{await factory.close();}
    }
  }finally{await rm(root,{recursive:true,force:true});}
},30000);
