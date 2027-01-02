import {afterEach, describe, expect, test} from 'vitest';
import {lstat, mkdtemp, mkdir, open, readFile, readdir, rename, rm, writeFile, type FileHandle} from 'node:fs/promises';
import {createHash, randomUUID} from 'node:crypto';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';

const guard = fileURLToPath(new URL('../src/host/administrator-test-run.py', import.meta.url));
const owned = new Map<string,FileHandle>();
afterEach(async () => {
  for (const [path, file] of owned) {
    await file.close();
    await rm(path, {recursive:true, force:true});
  }
  owned.clear();
});

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), 'coffee-fixture-'));
  let directory=await mkdtemp(join(root, 'pending-'));
  const held = await open(directory, 'r');
  owned.set(root,held);
  const text = await readFile('/proc/self/stat','utf8');
  const birth = text.slice(text.lastIndexOf(')')+2).split(' ')[19];
  const value = {pid:process.pid, birth, fd:held.fd, expiresAt:Date.now()+15000,
    nativePid:process.pid, nativeBirth:birth};
  const save = async (change = {}) => {
    const body=JSON.stringify({...value,nonce:randomUUID(),...change});
    await writeFile(join(directory,'.live'),body,{mode:0o600});
    const next=join(root,'coffee-test-'+createHash('sha256').update(body).digest('hex'));
    await rename(directory,next);
    directory=next;
  };
  await save();
  const invoke = (args:string[], env:Record<string,string> = {}) => {
    const child = spawn('python3', ['-I',guard,directory,...args], {
      env:{PATH:'/usr/bin:/bin', HOME:root, ...env}, stdio:['ignore','pipe','pipe']
    });
    let stdout='',stderr='';
    child.stdout.on('data', data => {stdout+=data;});
    child.stderr.on('data', data => {stderr+=data;});
    return new Promise<{code:number|null;stdout:string;stderr:string}>((ok,fail)=>{
      child.once('error',fail);
      child.once('close',code=>ok({code,stdout,stderr}));
    });
  };
  return {root, held, invoke, save, live:()=>directory};
}

describe.runIf(process.platform==='linux')('administrator test child lifetime',()=>{
  test('checks the live directory handle, birth, deadline and actual native ancestry', async()=>{
    const {invoke,save,held,live} = await fixture();
    expect(await invoke(['check'])).toEqual({code:0,stdout:'active\n',stderr:''});
    const marker=join(live(),'.live');
    const original=await readFile(marker,'utf8');
    await writeFile(marker,original+'\n');
    expect((await invoke(['check'])).code).toBe(125);
    await writeFile(marker,JSON.stringify({...JSON.parse(original),codex:{cli:'/fake'}}));
    expect((await invoke(['check'])).code).toBe(125);
    for (const patch of [{birth:'1'},{nativeBirth:'1'},{expiresAt:Date.now()-1}]) {
      await save(patch);
      expect((await invoke(['check'])).code).toBe(125);
    }
    const other = await fixture();
    await save({fd:other.held.fd});
    expect((await invoke(['check'])).code).toBe(125);
    const sibling = spawn('python3',['-c','import time;time.sleep(5)'], {stdio:'ignore'});
    try {
      const info = await readFile(`/proc/${sibling.pid}/stat`,'utf8');
      await save({nativePid:sibling.pid,nativeBirth:info.slice(info.lastIndexOf(')')+2).split(' ')[19]});
      expect((await invoke(['check'])).code).toBe(125);
      expect(sibling.exitCode).toBeNull();
    } finally {sibling.kill();}
    await save();
    await held.close();
    expect((await invoke(['check'])).code).toBe(125);
  });

  test('a Host crash invalidates a leftover marker even while the native task stays alive',async()=>{
    const {live,held,save,invoke}=await fixture();
    const host=spawn('python3',['-c','import time;time.sleep(7)'],{stdio:['ignore','ignore','ignore',held.fd]});
    try {
      const text=await readFile(`/proc/${host.pid}/stat`,'utf8');
      await save({pid:host.pid,fd:3,birth:text.slice(text.lastIndexOf(')')+2).split(' ')[19]});
      expect((await invoke(['check'])).code).toBe(0);
      const done=once(host,'exit');
      host.kill('SIGKILL');
      await done;
      expect((await invoke(['check'])).code).toBe(125);
      expect((await invoke(['run','touch','should-never-run'])).code).toBe(125);
      await expect(lstat(join(live(),'work','should-never-run'))).rejects.toMatchObject({code:'ENOENT'});
    } finally {host.kill();}
  });

  test('a killed watcher cannot leave its direct test process running',async()=>{
    const root=(await fixture()).live();
    const program="import os,time;open('direct','w').write(str(os.getpid()));time.sleep(7)";
    const watcher=spawn('python3',['-I',guard,root,'run','python3','-c',program],{
      env:{PATH:'/usr/bin:/bin',HOME:root},stdio:'ignore',
    });
    try {
      const read=()=>readFile(join(root,'work/direct'),'utf8').catch(()=>'');
      await expect.poll(read,{interval:20,timeout:2000}).toMatch(/^\d+$/);
      const pid=Number(await read());
      const running=async()=>{
        const text=await readFile(`/proc/${pid}/stat`,'utf8').catch((e:NodeJS.ErrnoException)=>{
          if(e.code!=='ENOENT')throw e;
          return '';
        });
        return Boolean(text&&!['X','Z'].includes(text.slice(text.lastIndexOf(')')+2).split(' ')[0]));
      };
      expect(await running()).toBe(true);
      const done=once(watcher,'exit');
      watcher.kill('SIGKILL');
      await done;
      await expect.poll(running,{interval:20,timeout:2000}).toBe(false);
    } finally {watcher.kill();}
  },8000);

  test.each(['complete','revoke','timeout'])('reaps detached children on %s without touching siblings',async reason=>{
    const {live,held,invoke,save} = await fixture();
    if(reason==='timeout')await save({expiresAt:Date.now()+1300});
    const program = `import os,signal,time
assert os.getcwd().endswith('/work')
assert os.environ['TMPDIR'].startswith(os.environ['HOME']+'/')
assert not any(k.startswith(('PI_', 'CODEX_', 'COFFEE_')) for k in os.environ)
if os.fork()==0:
    os.setsid()
    if os.fork(): os._exit(0)
    signal.signal(signal.SIGTERM,signal.SIG_IGN)
    with open('pid','w') as f: f.write(str(os.getpid()))
    time.sleep(7)
else:
    while not os.path.exists('pid'): time.sleep(.01)
    time.sleep(${reason==='complete' ? '.1' : '7'})
`;
    const sibling = spawn('python3',['-c','import time;time.sleep(7)'],{stdio:'ignore'});
    try {
      const done = invoke(['run','python3','-c',program],{PI_MCP_TEST:'fake',CODEX_API_KEY:'fake'});
      const read = () => readFile(join(live(),'work/pid'),'utf8').catch(()=>'');
      await expect.poll(read,{interval:20,timeout:2000}).toMatch(/^\d+$/);
      const pid = Number(await read());
      if(reason==='revoke')await held.close();
      expect((await done).code).toBe(reason==='complete'?0:125);
      expect(()=>process.kill(pid,0)).toThrow();
      expect(sibling.exitCode).toBeNull();
    } finally {sibling.kill();}
  },10000);

  test('starts native exec in a fresh home with sealed, non-refreshable synthetic login only',async()=>{
    const {root,invoke,save,live} = await fixture();
    const source=join(root,'source');
    await mkdir(source,{mode:0o700});
    const cli=join(root,'host-cli');
    const nodeDir=join(root,'trusted-node');
    await mkdir(nodeDir,{mode:0o700});
    const other=join(root,'wrong-login');
    await mkdir(other,{mode:0o700});
    await writeFile(join(other,'auth.json'),JSON.stringify({auth_mode:'apikey',OPENAI_API_KEY:'wrong-key'}),{mode:0o600});
    await writeFile(join(root,'codex'),'#!/bin/sh\nexit 77\n',{mode:0o700});
    await writeFile(cli,`#!/usr/bin/python3
import os,sys,json,fcntl
from pathlib import Path
home=Path(os.environ['HOME'])
cfg=Path(os.environ['CODEX_HOME'])
assert Path.cwd()==home/'work' and not list(Path.cwd().iterdir())
assert cfg==home/'.codex' and os.environ['CODEX_SQLITE_HOME']==str(cfg)
assert os.environ['PATH']==str(home.parent.parent/'trusted-node')+':/usr/local/bin:/usr/bin:/bin'
assert not any(k.startswith(('PI_','COFFEE_','SSH_','NODE_','CODEX_API_KEY')) for k in os.environ)
assert not (cfg/'config.toml').exists()
assert sys.argv[1]=='exec' and '--ephemeral' in sys.argv and '--ignore-user-config' in sys.argv
assert sys.argv[-1]=='isolated control'
with open(cfg/'auth.json') as f:
    assert fcntl.fcntl(f,fcntl.F_GET_SEALS)&fcntl.F_SEAL_WRITE
    data=json.load(f)
if data['auth_mode']=='apikey':
    assert data['OPENAI_API_KEY']=='fake-key'
else:
    assert data['auth_mode']=='chatgptAuthTokens'
    assert data['tokens']['refresh_token']=='' and data['tokens']['account_id']=='fixture'
    assert 'DO_NOT_COPY' not in str(data)
print('ok')
`,{mode:0o700});
    const env={CODEX_HOME:other,PATH:root+':/usr/bin:/bin',PI_COFFEE_HOST_TOKEN:'fake',
      COFFEE_TOOLS_URL:'fake',NODE_OPTIONS:'fake',SSH_AUTH_SOCK:'fake'};
    const args=['codex','--model','example','isolated control'];
    const success={code:0,stdout:'ok\n',stderr:''};
    expect((await invoke(args,{...env,CODEX_API_KEY:'fake-key'})).code).toBe(125);
    const codex={cli,home:source,nodeDir};
    for(const override of [{cli:'codex'},{nodeDir:'./node'},{home:source+'/../source'}]){
      await save({codex:{...codex,...override}});
      expect((await invoke(args,{...env,CODEX_API_KEY:'fake-key'})).code).toBe(125);
    }
    await save({codex});
    const credentials=join(source,'auth.json');
    // Even a key the fixture CLI would accept cannot replace the bound login.
    expect((await invoke(args,{...env,CODEX_API_KEY:'fake-key'})).code).toBe(125);
    await writeFile(credentials,JSON.stringify({auth_mode:'apikey',OPENAI_API_KEY:'fake-key'}),{mode:0o600});
    expect(await invoke(args,{...env,CODEX_API_KEY:'wrong-key'})).toEqual(success);
    const auth=(exp:number)=>{
      const payload=Buffer.from(JSON.stringify({exp,'https://api.openai.com/auth':{chatgpt_account_id:'fixture'}})).toString('base64url');
      return JSON.stringify({auth_mode:'chatgpt',tokens:{account_id:'fixture',access_token:'a.'+payload+'.c',
        refresh_token:'DO_NOT_COPY',id_token:'DO_NOT_COPY'}});
    };
    const original=auth(Math.floor(Date.now()/1000)+600);
    await writeFile(credentials,original,{mode:0o600});
    expect(await invoke(args,{...env,CODEX_API_KEY:'wrong-key'})).toEqual(success);
    expect(await readFile(credentials,'utf8')).toBe(original);
    for(const dir of (await readdir(live())).filter(name=>name.startsWith('home-'))){
      await expect(lstat(join(live(),dir,'.codex','auth.json'))).rejects.toMatchObject({code:'ENOENT'});
    }
    for(const options of [['resume'],['--last'],['--config','x=y','isolated control'],['resume','--last']]){
      expect((await invoke(['codex',...options],env)).code).toBe(125);
    }
    await writeFile(credentials,auth(1));
    const result=await invoke(args,{...env,CODEX_API_KEY:'fake-key'});
    expect(result.code).toBe(125);
    expect(result.stderr).not.toContain('DO_NOT_COPY');
    await rm(credentials);
    expect((await invoke(args,env)).code).toBe(125);
  });
});
