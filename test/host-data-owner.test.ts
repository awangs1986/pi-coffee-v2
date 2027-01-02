import {execFile, spawn} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {promisify} from 'node:util';
import {once} from 'node:events';
import {lstat, mkdir, mkdtemp, readFile, rename, rm, symlink, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {NativeWriterCustody} from '../src/host/native-custody.js';
import {afterEach, expect, it} from 'vitest';
import {confirmBackupRollback,confirmHostHandoff,confirmPersonalSource} from '../scripts/lib/host-handoff.mjs';
import {approvedPlan} from './helpers/approved-restore-plan.js';

const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => {
  while (cleanup.length) await cleanup.pop()!();
});

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), 'coffee-host-owner-'));
  cleanup.push(() => rm(root, {recursive: true, force: true}));
  return root;
}

async function launch(home: string, environment: NodeJS.ProcessEnv = {}, role = 'host', args: string[] = [],
  confirm?: (challenge: {pid:number; instance:string; deadline:number; challenge:string}) => Promise<boolean>) {
  const child = spawn(process.execPath, ['dist/src/main.js', role, ...args], {
    env: {
      PATH: process.env.PATH, HOME: home, PI_OFFLINE: '1',
      PI_COFFEE_WORKDIR: join(home, 'work'), PI_COFFEE_SESSION_DIR: join(home, 'sessions'),
      PI_COFFEE_AGENT_DIR: join(home, 'pi'), PI_COFFEE_TMP_ROOT: join(home, 'tmp'),
      PI_COFFEE_HOST_BIND: '127.0.0.1', PI_COFFEE_BACKUP_ADMIN:'fixtureadmin',PI_COFFEE_HOST_PORT: '0',
      PI_COFFEE_HOST_TOKEN: 'fixture', PI_COFFEE_TRANSFER_BIND: 'off', PI_COFFEE_EXTENSIONS: 'off',
      PI_COFFEE_WEB_PORT: '0', PI_COFFEE_ALLOW_UNAUTHENTICATED: '1',
      ...environment,
    },
    stdio: ['ignore', 'pipe', 'pipe', confirm ? 'pipe' : 'ignore'],
  });
  const verifier = args.includes('--rollback-backup-fd=3') ? confirmBackupRollback :
    args.includes('--requalify-personal-fd=3') ? confirmPersonalSource : confirmHostHandoff;
  const handoff = confirm && verifier(child, confirm).catch(() => ({status:'refused'}));
  let output = '';
  child.stdout.on('data', chunk => output += chunk);
  child.stderr.on('data', chunk => output += chunk);
  const closed = once(child, 'close');
  const stop = async (signal: NodeJS.Signals = 'SIGTERM') => {
    if (child.exitCode === null && child.signalCode === null) child.kill(signal);
    await closed;
  };
  cleanup.push(stop);
  const port = () => output.match(/Host ws:\/\/127\.0\.0\.1:(\d+)\/host/)?.[1];
  await expect.poll(() => Boolean(port() || child.exitCode !== null), {timeout: 15000}).toBe(true);
  return {port: port(), stop, code: child.exitCode, handoff:await handoff, get output() { return output; }};
}

function timings(instance: {output: string}) {
  return instance.output.split('\n').filter(line => line.includes('"event":"service_timing"') && line.endsWith('}'))
    .map(line => JSON.parse(line));
}

it('keeps personal ownership and the same tasks with external backup unavailable', async () => {
  const home = await fixture();
  const controls = join(home, 'controls');
  const env = {PI_COFFEE_PERSONAL_BACKUP:'1', PI_COFFEE_BACKUP_ROOT:controls};
  const first = await launch(home, env);
  expect(first.port, first.output).toBeDefined();
  await first.stop();
  const task = {id:'retained', engine:'codex', runState:'idle', nativeBinding:{nativeId:'original'}};
  const registry = join(home, 'work/projects/.coffee/state.json');
  await writeFile(registry, JSON.stringify({version:2, projects:[], conversations:[task]}));

  // The old inventory endpoint has already been retired. Neither this endpoint
  // nor a reachable plugin root can be a prerequisite for serving live data.
  const offline = join(home,'disconnected');
  await symlink(join(home,'missing-media'),offline);
  const external = {...env, PI_COFFEE_BACKUP_CLI:join(home,'uninstalled-backup'),
    PI_COFFEE_BACKUP_PLUGIN_ROOT:offline, PI_COFFEE_BACKUP_INVENTORY_URL:'http://127.0.0.1'};
  const host = await launch(home, external);
  expect(host.port, host.output).toBeDefined();
  const response = await fetch(`http://127.0.0.1:${host.port}/api/workspace`, {headers:{authorization:'Bearer fixture'}});
  expect(response.status).toBe(200);
  expect((await response.json()).conversations).toMatchObject([task]);
  const contender = await launch(home, {...external, PI_COFFEE_BACKUP_PLUGIN_ROOT:join(home,'elsewhere')});
  expect(contender.port).toBeUndefined();
  expect(contender.output).toContain('Host data already owned');
}, 55000);

it('does not resume legacy writers when the external plugin and both settings disappear',async()=>{
  const home=await fixture(),root=join(home,'controls');
  const env={PI_COFFEE_PERSONAL_BACKUP:'1',PI_COFFEE_BACKUP_ROOT:root};
  const info=async(instance:Awaited<ReturnType<typeof launch>>)=>{
    expect(instance.port,instance.output).toBeDefined();
    const response=await fetch('http://127.0.0.1:'+instance.port+'/api/backup',{headers:{authorization:'Bearer fixture'}});
    expect(response.status).toBe(200);
    return response.json();
  };
  const original=await launch(home,env);
  expect((await info(original)).personal).toBe(true);
  await original.stop();
  const installed=await launch(home,{...env,PI_COFFEE_BACKUP_CLI:join(home,'rust'),PI_COFFEE_BACKUP_PLUGIN_ROOT:join(home,'plugin')});
  expect((await info(installed)).plugin).toEqual({available:false});
  await installed.stop();
  const removed=await launch(home,env);
  const state=await info(removed);
  expect(state.plugin).toEqual({available:false});
  expect(state.schedule).toBeUndefined();
  expect(state.repository).toBeUndefined();
  const workspace=await fetch('http://127.0.0.1:'+removed.port+'/api/workspace',{headers:{authorization:'Bearer fixture'}});
  expect(workspace.status).toBe(200);
  const legacy=(command:string)=>promisify(execFile)(process.execPath,['dist/src/backup-cli.js',command,'--root',root],
    {env:{PATH:process.env.PATH,HOME:home},timeout:5000});
  await expect(legacy('schedule-tick')).rejects.toMatchObject({stderr:expect.stringContaining('external_scheduler_selected')});
  await expect(legacy('run')).rejects.toMatchObject({stderr:expect.stringContaining('external_scheduler_selected')});
},65000);

it('requires a distinct maintenance confirmation to return an external installation to the legacy scheduler',async()=>{
  const home=await fixture(),root=join(home,'controls');
  const env={PI_COFFEE_PERSONAL_BACKUP:'1',PI_COFFEE_BACKUP_ROOT:root};
  const switched=await launch(home,{...env,PI_COFFEE_BACKUP_CLI:join(home,'rust')});
  expect(switched.port,switched.output).toBeDefined();
  await switched.stop();
  const args=['--rollback-backup-fd=3'];
  const attempt=await launch(home,env,'host',args);
  expect(attempt.port,attempt.output).toBeUndefined();
  const tick=()=>promisify(execFile)(process.execPath,['dist/src/backup-cli.js','schedule-tick','--root',root],
    {env:{PATH:process.env.PATH,HOME:home}});
  await expect(tick()).rejects.toMatchObject({stderr:expect.stringContaining('external_scheduler_selected')});
  const refused=await launch(home,env,'host',args,async()=>false);
  expect(refused.handoff).toMatchObject({status:'refused'});
  expect(refused.code).not.toBe(0);
  await expect(tick()).rejects.toMatchObject({stderr:expect.stringContaining('external_scheduler_selected')});
  const approved=await launch(home,env,'host',args,async()=>true);
  expect(approved.handoff,approved.output).toMatchObject({status:'confirmed'});
  expect(approved.code,approved.output).toBe(0);
  expect(JSON.parse((await tick()).stdout)).toMatchObject({dispatched:false});
  const legacy=await launch(home,env);
  expect(legacy.port,legacy.output).toBeDefined();
  const state=await fetch('http://127.0.0.1:'+legacy.port+'/api/backup',{headers:{authorization:'Bearer fixture'}});
  expect(await state.json()).toMatchObject({personal:true});
},90000);

it('keeps a damaged migration receipt offline even when the Rust settings are still present',async()=>{
  const home=await fixture(),root=join(home,'controls');
  const dir=join(root,'backup-owner');
  await mkdir(dir,{recursive:true,mode:0o700});
  await writeFile(join(dir,'decision.json'),'{',{mode:0o600});
  const host=await launch(home,{PI_COFFEE_PERSONAL_BACKUP:'1',PI_COFFEE_BACKUP_ROOT:root,
    PI_COFFEE_BACKUP_CLI:join(home,'uninstalled'),PI_COFFEE_BACKUP_PLUGIN_ROOT:join(home,'plugin')});
  expect(host.port,host.output).toBeDefined();
  const response=await fetch('http://127.0.0.1:'+host.port+'/api/backup',{headers:{authorization:'Bearer fixture'}});
  expect(await response.json()).toMatchObject({plugin:{available:false}});
  await expect(promisify(execFile)(process.execPath,['dist/src/backup-cli.js','schedule-tick','--root',root],
    {env:{PATH:process.env.PATH,HOME:home}})).rejects.toMatchObject({stderr:expect.stringContaining('external_scheduler_selected')});
  expect(await readFile(join(dir,'decision.json'),'utf8')).toBe('{');
},30000);

it('does not initialize over a lost personal workspace when external backup is selected', async () => {
  const home = await fixture();
  const env = {PI_COFFEE_PERSONAL_BACKUP:'1', PI_COFFEE_BACKUP_ROOT:join(home,'controls')};
  const host = await launch(home,env);
  expect(host.port,host.output).toBeDefined();
  await host.stop();
  const projects = join(home,'work/projects');
  await rename(projects,join(home,'detached-projects'));
  const candidate = await launch(home,{...env,PI_COFFEE_BACKUP_PLUGIN_ROOT:join(home,'plugin')});
  expect(candidate.port).toBeUndefined();
  expect(candidate.output).toContain('Host project registry unavailable');
  await expect(lstat(projects)).rejects.toMatchObject({code:'ENOENT'});
  await rename(join(home,'detached-projects'),projects);
  const recovered = await launch(home,env);
  expect(recovered.port,recovered.output).toBeDefined();
}, 55000);

it('keeps unfinished restore publications fenced after selecting external backup', async () => {
  const home = await fixture();
  const controls = join(home,'controls');
  const env = {PI_COFFEE_PERSONAL_BACKUP:'1', PI_COFFEE_BACKUP_ROOT:controls};
  const before = await launch(home,env);
  expect(before.port,before.output).toBeDefined();
  await before.stop();
  const plan = approvedPlan();
  plan.state = 'publishing';
  const path = join(controls,'restore-runtime',plan.id+'.json');
  await writeFile(path,JSON.stringify(plan),{mode:0o600});
  const after = await launch(home,{...env, PI_COFFEE_BACKUP_CLI:join(home,'uninstalled')});
  expect(after.port,after.output).toBeDefined();
  const response = await fetch(`http://127.0.0.1:${after.port}/api/workspace`, {
    method:'POST', headers:{authorization:'Bearer fixture','content-type':'application/json'},
    body:JSON.stringify({action:'sidebar_group_create',name:'blocked'}),
  });
  expect(response.status).toBe(409);
  expect(await response.json()).toEqual({error:'Task storage is fenced by an unfinished recovery or source operation'});
  expect(await readFile(path,'utf8')).toBe(JSON.stringify(plan));
}, 55000);

it('serves backup-source only to the local trusted CLI and exports the real Pi binding plus an empty account',async()=>{
  const home=await fixture();
  const accounts=join(home,'accounts.json');
  const binding=(login:string,userId:number)=>({login,userId,gitEmail:login+'@example.test',token:'fixture-'+login});
  await mkdir(join(home,'pi'),{mode:0o700});
  await mkdir(join(home,'sessions','alice'),{recursive:true,mode:0o700});
  await writeFile(accounts,JSON.stringify({version:1,accounts:{alice:binding('alice',1),empty:binding('empty',2)}}));
  await writeFile(join(home,'release.json'),JSON.stringify({version:'2.1.2',sourceCommit:'a'.repeat(40)}));
  const binary=process.env.PI_COFFEE_TEST_RUST_BACKUP;
  const pluginRoot=join(home,'plugin');
  const host=await launch(home,{PI_COFFEE_PERSONAL_BACKUP:'1',PI_COFFEE_BACKUP_USERS:'alice,empty',
    PI_COFFEE_BACKUP_ROOT:join(home,'controls'),PI_COFFEE_BACKUP_CLI:binary??join(home,'unavailable'),
    PI_COFFEE_BACKUP_PLUGIN_ROOT:pluginRoot,
    PI_COFFEE_RELEASE_DIR:home, PI_COFFEE_GITEA_ACCOUNTS_FILE:accounts});
  expect(host.port,host.output).toBeDefined();
  const headers={authorization:'Bearer fixture','x-pi-coffee-user':'alice','x-pi-coffee-actor':'alice','content-type':'application/json'};
  const post=(action:string,body:object)=>fetch(`http://127.0.0.1:${host.port}/api/${action}`,{method:'POST',headers,body:JSON.stringify(body)});
  const body={schemaVersion:1,format:'coffee-source-bundle-v1',operationId:randomUUID(),selection:{kind:'all'}};
  expect((await post('backup-source',{action:'export',actor:'fixtureadmin',request:body})).status).toBe(403);
  const task=await post('workspace',{action:'conversation',workspaceKind:'chat',engine:'pi',id:'personal-cycle'});
  expect(task.status).toBe(200);
  const data=await task.json(), conversation=data.conversation??data;
  await writeFile(join(conversation.cwd,'attachment.txt'),'private attachment');
  const {SessionManager}=await import('@earendil-works/pi-coding-agent');
  const native=SessionManager.create(conversation.cwd,join(home,'sessions','alice'),{id:conversation.id});
  native.appendMessage({role:'user',content:'personal persisted history',timestamp:1});
  const file=join(home,'request.json');
  await writeFile(file,JSON.stringify(body),{mode:0o600});
  const cli=async(...args:string[])=>JSON.parse((await promisify(execFile)(process.execPath,['scripts/pi-coffee','backup-source',...args],
    {env:{PATH:process.env.PATH,HOME:home,PI_COFFEE_BACKUP_ADMIN:'fixtureadmin',PI_COFFEE_HOST_PORT:host.port,PI_COFFEE_HOST_TOKEN:'fixture'}})).stdout);
  expect(await cli('describe')).toMatchObject({apiVersion:1,formats:[body.format],engines:['pi','codex']});
  const reply=await cli('export','--request',file);
  expect(reply).toMatchObject({operationId:body.operationId,state:'succeeded'});
  expect(await cli('status','--operation-id',body.operationId)).toEqual(reply);
  const {bundleDirectory}=reply.result;
  const manifest=JSON.parse(await readFile(join(bundleDirectory,'manifest.json'),'utf8'));
  expect(manifest.members).toMatchObject([{scope:'alice',taskId:conversation.id,nativeBindings:[conversation.id]}]);
  expect(manifest.objects.some((o:any)=>o.scope==='empty'&&o.category==='account')).toBe(true);
  expect(manifest.objects.some((o:any)=>o.path.endsWith('/attachment.txt'))).toBe(true);
  expect(JSON.stringify([reply,manifest])).not.toContain('fixture-alice');
  const objectId=manifest.members[0].sources.find((s:any)=>s.recoveryKey==='native-session/'+conversation.id).objectId;
  const nativePath=manifest.objects.find((o:any)=>o.id===objectId).path;
  expect(SessionManager.open(join(bundleDirectory,nativePath)).buildSessionContext().messages)
    .toMatchObject([{role:'user',content:'personal persisted history'}]);
  if(binary){
    const disk=join(home,'disk'),key=join(home,'recovery');
    await mkdir(disk,{mode:0o700});
    const plugin=(op:string,...args:string[])=>promisify(execFile)(binary,[op,'--root',pluginRoot,...args],{
      env:{PATH:process.env.PATH,HOME:home},
    });
    await plugin('configure','--binary',process.env.PI_COFFEE_TEST_RESTIC!,'--destination',disk);
    await plugin('export','--output',key);
    await plugin('verify','--recovery',key);
    const job=JSON.parse((await plugin('run','--bundle',bundleDirectory,'--operation-id',body.operationId)).stdout);
    expect(job).toMatchObject({state:'succeeded',verification:'snapshot-read',operationId:body.operationId,
      manifestSha256:reply.result.manifestSha256,bundleId:reply.result.bundleId});
    expect(await cli('release','--operation-id',body.operationId)).toMatchObject({state:'succeeded',released:true});
    await expect(lstat(bundleDirectory)).rejects.toMatchObject({code:'ENOENT'});
    console.info('backup-source verified',body.operationId,job.manifestSha256);
  }
},55000);

it('reports the missing volume enrollment stage without exposing any data path or starting a Host', async () => {
  const home = await fixture();
  const host = await launch(home, {PI_COFFEE_PERSONAL_BACKUP:'1',PI_COFFEE_BACKUP_ROOT:join(home,'backup')},
    'host', ['--reconcile-personal-volume']);
  expect(host.code).toBe(1);
  expect(host.port).toBeUndefined();
  expect(host.output).toContain('"reason":"volume_registration"');
  expect(host.output).not.toContain(home);
}, 25000);

it('times the first authorized workspace read separately from Host listen and health', async () => {
  const home = await fixture();
  const host = await launch(home);
  expect(host.port, host.output).toBeDefined();
  const base = `http://127.0.0.1:${host.port}`;
  expect((await fetch(base + '/healthz')).status).toBe(200);
  expect((await fetch(base + '/api/workspace')).status).toBe(401);
  expect(timings(host).at(-1)).toMatchObject({role:'host', stage:'listen', status:'completed',
    unknown:expect.arrayContaining(['businessReady', 'handoff'])});
  for (let i = 0; i < 2; i++) {
    const response = await fetch(base + '/api/workspace', {headers:{authorization:'Bearer fixture'}});
    expect(response.status).toBe(200);
    await response.json();
  }
  await host.stop();
  const rows = timings(host);
  expect(new Set(rows.map(row => row.instance)).size).toBe(1);
  expect(rows.filter(row => row.status === 'completed').map(row => row.stage))
    .toEqual(['leases', 'startupReceipts', 'firstCheck', 'listen', 'businessReady', 'taskWait', 'shutdownReceipts', 'close']);
  for (const row of rows.filter(row => row.status === 'completed')) {
    expect(row.elapsedMs).toBeGreaterThanOrEqual(0);
    expect(row.sinceStartMs).toBeGreaterThanOrEqual(row.elapsedMs);
  }
  expect(JSON.stringify(rows)).not.toContain(home);
  expect(JSON.stringify(rows)).not.toContain('fixture');
}, 25000);

it('observes Web business readiness only when the gateway has served a Host workspace', async () => {
  const home = await fixture();
  const pair = await launch(home, {PI_COFFEE_WEB_BIND:'127.0.0.1'}, 'all');
  const webAddress = () => pair.output.match(/Web (http:\/\/127\.0\.0\.1:\d+)\//)?.[1];
  await expect.poll(webAddress).toBeDefined();
  expect((await fetch(webAddress() + '/healthz')).status).toBe(200);
  expect(timings(pair).some(row => row.stage === 'businessReady')).toBe(false);
  const response = await fetch(webAddress() + '/api/workspace');
  expect(response.status).toBe(200);
  expect((await response.json()).conversations).toEqual([]);
  await pair.stop();
  const ready = timings(pair).filter(row => row.stage === 'businessReady');
  expect(ready.map(row => row.role)).toEqual(['host','web']);
  expect(ready[0].instance).not.toBe(ready[1].instance);
}, 25000);

it('refuses another full Host through a project alias before startup can reconcile live tasks', async () => {
  const root = await fixture();
  const owner = await launch(root);
  expect(owner.port, owner.output).toBeDefined();
  const projects = join(root, 'work', 'projects');
  const registry = join(projects, '.coffee', 'state.json');
  const active = JSON.stringify({
    version: 2, projects: [], conversations: [
      {id: 'answer', engine: 'pi', runState: 'running', acceptedRequestIds: ['pending']},
      {id: 'prepare', engine: 'codex', creationState: 'creating'},
      {id: 'fork', engine: 'pi', fork: {status: 'preparing'}},
      {id: 'switch', engine: 'codex', takeover: {status: 'preparing'}, nativeBinding: {nativeId: 'old'}},
    ],
  });
  await writeFile(registry, active);
  const alias = join(root, 'alias');
  await symlink(projects, alias, 'dir');
  const candidate = await launch(join(root, 'candidate'), {PI_COFFEE_PROJECT_ROOT: alias}, 'all');
  expect(await readFile(registry, 'utf8')).toBe(active);
  expect(candidate.port).toBeUndefined();
  expect(candidate.code).toBe(1);
  expect(candidate.output).toContain('Host data already owned');
  expect((await fetch(`http://127.0.0.1:${owner.port}/healthz`)).status).toBe(200);
}, 35000);

it('blocks an unguarded legacy registry and a crashed generation until distinct external handoffs', async () => {
  const root = await fixture();
  const registry = join(root, 'work/projects/.coffee');
  await mkdir(registry, {recursive: true, mode: 0o700});
  const previous = JSON.stringify({version: 2, projects: [], conversations: [{id: 'active', runState: 'running'}]});
  await writeFile(join(registry, 'state.json'), previous);

  const legacy = await launch(root);
  expect(legacy.port).toBeUndefined();
  expect(legacy.output).toContain('Host handoff required');
  expect(timings(legacy).at(-1)).toMatchObject({stage:'firstCheck', status:'failed',
    unknown:expect.arrayContaining(['listen','businessReady','handoff'])});
  expect(await readFile(join(registry, 'state.json'), 'utf8')).toBe(previous);
  const handoff = (output: string) => {
    const challenge = output.match(/Host handoff required: ([0-9a-f]{64})/)?.[1];
    expect(challenge).toBeDefined();
    return ['--confirm-stopped-host-group-scheduler-and-writers', challenge!];
  };
  const first = await launch(root, {}, 'host', handoff(legacy.output));
  expect(first.port, first.output).toBeDefined();
  expect(timings(first)).toContainEqual(expect.objectContaining({stage:'handoff', status:'completed'}));
  expect(JSON.stringify(timings(first))).not.toContain(handoff(legacy.output)[1]);
  await first.stop('SIGKILL');
  const stale = await launch(root, {}, 'host', handoff(legacy.output));
  expect(stale.port).toBeUndefined();
  expect(handoff(stale.output)).not.toEqual(handoff(legacy.output));
  const reclaimed = await launch(root, {}, 'host', handoff(stale.output));
  expect(reclaimed.port, reclaimed.output).toBeDefined();
  await reclaimed.stop();
  const normal = await launch(root);
  expect(normal.port, normal.output).toBeDefined();
}, 85000);

it('refuses incomplete native launch evidence before personal backup rewrites its inventory', async () => {
  const root = await fixture();
  const backup = join(root, 'backup');
  const runtime = join(backup, 'personal');
  const custody = new NativeWriterCustody(join(runtime, 'writers'), {lock: join(runtime, 'writers.lock')});
  await custody.prepare({executable: process.execPath, args: ['-e', '']});
  const inventory = join(runtime, 'inventory-token');
  await writeFile(inventory, 'previous', {mode: 0o600});
  const candidate = await launch(root, {PI_COFFEE_BACKUP_ROOT: backup, PI_COFFEE_PERSONAL_BACKUP: '1'});
  expect(candidate.port).toBeUndefined();
  expect(candidate.output).toContain('Host native writers unresolved');
  expect(timings(candidate)).toContainEqual(expect.objectContaining({
    stage:'startupWriters', status:'failed', counts:expect.objectContaining({found:1, checked:0, files:2}),
  }));
  expect(await readFile(inventory, 'utf8')).toBe('previous');
  expect((await custody.state()).state).toBe('unknown');
}, 20000);

it('keeps checking mutable history and refuses a missing previously closed writer even after a new launch', async () => {
  const home = await fixture(), backup = join(home, 'backup'), runtime = join(backup, 'personal');
  const env = {PI_COFFEE_BACKUP_ROOT:backup, PI_COFFEE_PERSONAL_BACKUP:'1'};
  const custody = new NativeWriterCustody(join(runtime,'writers'), {lock:join(runtime,'writers.lock')});
  const finish = async () => {
    const launch = await custody.prepare({executable:'/bin/true'});
    const child = spawn(process.execPath,[launch.cliPath],{env:{PATH:process.env.PATH,...launch.env}});
    expect((await once(child,'close'))[0]).toBe(0);
    return launch.env.PI_COFFEE_CUSTODY_DIR;
  };
  const first = await finish();
  const host = await launch(home,env);
  expect(host.port, host.output).toBeDefined();
  await host.stop();
  expect(timings(host).find(row => row.stage === 'shutdownWriters' && row.status === 'completed').counts)
    .toMatchObject({checked:1, sealed:0, files:2});
  await finish();
  await rm(first, {recursive:true});
  const lost = await launch(home,env);
  expect(lost.port).toBeUndefined();
  expect(lost.output).toContain('Host native writers unresolved');
}, 45000);

// Optional isolated fixture prepared by the test operator. Two synthetic
// closed launches in the immutable layer, no live launches or owner receipts.
it.skipIf(!process.env.PI_COFFEE_SYNTHETIC_HISTORY)('checks the immutable view against the full scan before skipping historical files', async () => {
  const home = await fixture();
  const backup = process.env.PI_COFFEE_SYNTHETIC_HISTORY!;
  expect(await readFile(join(backup,'.synthetic-history'),'utf8')).toBe('isolated-custody-fixture-v1\n');
  const host = await launch(home,{PI_COFFEE_BACKUP_ROOT:backup, PI_COFFEE_PERSONAL_BACKUP:'1'});
  expect(host.port,host.output).toBeDefined();
  await host.stop();
  const rows = timings(host).filter(row => row.status === 'completed');
  expect(rows.find(row => row.stage === 'startupWriters').counts).toMatchObject({compared:2, checked:2, files:4});
  expect(rows.find(row => row.stage === 'shutdownWriters').counts).toMatchObject({sealed:2, checked:0, files:0});
  const runtime = join(backup,'personal');
  const oldReader = new NativeWriterCustody(join(runtime,'writers'),{lock:join(runtime,'writers.lock')});
  expect(await oldReader.state()).toEqual({state:'quiescent'});
}, 45000);

it('requires a bound personal handoff for a historical warning and never clears backup protection', async () => {
  const home = await fixture();
  const backup = join(home,'backup'), runtime = join(backup,'personal');
  const marker = join(backup,'unmanaged-writer-seen');
  const warning = 'Uncoordinated native writer; reconcile before capture.\n';
  const lock = join(runtime,'writers.lock');
  const env = {PI_COFFEE_BACKUP_ROOT:backup, PI_COFFEE_PERSONAL_BACKUP:'1'};
  await mkdir(runtime,{recursive:true,mode:0o700});
  const custody = new NativeWriterCustody(join(runtime,'writers'),{lock});
  const command = await custody.prepare({executable:'/bin/true'});
  const writer = spawn(process.execPath,[command.cliPath],{env:{PATH:process.env.PATH,...command.env}});
  await once(writer,'close');
  expect(await custody.state()).toEqual({state:'quiescent'});
  await writeFile(marker,warning,{mode:0o600});
  async function challenge(args:string[] = []) {
    const view = await launch(home,env,'host',args);
    expect(view.port).toBeUndefined();
    expect(view.output).toContain('Host handoff required');
    return ['--confirm-stopped-host-group-scheduler-and-writers',view.output.match(/Host handoff required: ([0-9a-f]{64})/)![1]];
  }
  const first = await challenge();
  await writeFile(marker,warning);
  const next = await challenge(first);
  expect(next).not.toEqual(first);
  const {acquireFileLease} = await import('../src/host/linux-file-lease.js');
  const held = acquireFileLease(lock,'shared');
  expect(held).toBeDefined();
  try {
    const denied = await launch(home,env,'host',next);
    expect(denied.port).toBeUndefined();
    expect(denied.output).toContain('Host native writers unresolved');
  } finally {held?.release();}
  const accepted = await launch(home,env,'host',next);
  expect(accepted.port,accepted.output).toBeDefined();
  await accepted.stop();
  for (const stage of ['startupWriters', 'shutdownWriters']) {
    const scan = timings(accepted).find(row => row.stage === stage && row.status === 'completed');
    expect(scan.counts).toMatchObject({found:1, checked:1, files:2, upTo1KiB:2, upTo8KiB:0, above8KiB:0});
    expect(scan.counts.bytes).toBeGreaterThan(0);
  }
  const clean = await launch(home,env);
  expect(clean.port,clean.output).toBeDefined();
  await clean.stop();
  expect(await readFile(marker,'utf8')).toBe(warning);
  const {PersonalBackup} = await import('../src/host/personal-backup.js');
  expect((await (await PersonalBackup.open(backup)).sourceProof()).known).toBe(false);
  await custody.prepare({executable:'/bin/true'});
  const incomplete = await launch(home,env,'host',next);
  expect(incomplete.port).toBeUndefined();
  expect(incomplete.output).toContain('Host native writers unresolved');
}, 90000);

it('accepts one private handoff under the live writer lock and rejects a changed warning without publishing', async () => {
  const home = await fixture(), backup = join(home,'backup'), runtime = join(backup,'personal');
  const lock = join(runtime,'writers.lock'), marker = join(backup,'unmanaged-writer-seen');
  const warning = 'Uncoordinated native writer; reconcile before capture.\n';
  const env = {PI_COFFEE_BACKUP_ROOT:backup, PI_COFFEE_PERSONAL_BACKUP:'1', PI_COFFEE_BACKUP_ADMIN:'fixtureadmin'};
  const custody = new NativeWriterCustody(join(runtime,'writers'), {lock});
  const prepared = await custody.prepare({executable:'/bin/true'});
  const writer = spawn(process.execPath,[prepared.cliPath],{env:{PATH:process.env.PATH,...prepared.env}});
  await once(writer,'close');
  await writeFile(marker,warning,{mode:0o600});
  const args = ['--handoff-fd=3'];
  const denied = await launch(home,env,'host',args,async () => false);
  expect(denied.port).toBeUndefined();
  expect(denied.handoff.status).toBe('refused');
  const expired = await launch(home,{...env, PI_COFFEE_HANDOFF_TIMEOUT_MS:'250'},'host',args,async () => {
    await new Promise(resolve => setTimeout(resolve,500));
    return true;
  });
  expect(expired.port).toBeUndefined();
  expect(expired.handoff.status).toBe('refused');
  const changed = await launch(home,env,'host',args,async () => { await writeFile(marker,warning); return true; });
  expect(changed.port).toBeUndefined();
  expect(changed.handoff.status).toBe('refused');
  const newRisk = await launch(home,env,'host',args,async () => {
    // A later unmanaged writer keeps the original warning file intact.
    await writeFile(join(runtime,'unmanaged-revision.json'),
      JSON.stringify({id:'00000000-0000-4000-8000-000000000001'}),{mode:0o600});
    return true;
  });
  expect(newRisk.port).toBeUndefined();
  expect(newRisk.handoff.status).toBe('refused');
  const {acquireFileLease} = await import('../src/host/linux-file-lease.js');
  let challenge = '', instance = '', held = false;
  const accepted = await launch(home,env,'host',args,async request => {
    challenge = request.challenge;
    instance = request.instance;
    const conflicting = acquireFileLease(lock,'shared');
    held = !conflicting;
    conflicting?.release();
    return held;
  });
  expect(held).toBe(true);
  expect(accepted.port,accepted.output).toBeDefined();
  expect(accepted.handoff.status).toBe('confirmed');
  expect(accepted.output).not.toContain(challenge);
  expect(timings(accepted).filter(row => row.stage === 'startupWriters' && row.status === 'completed'))
    .toEqual([expect.objectContaining({instance, counts:expect.objectContaining({checked:1})})]);
  await accepted.stop();
  const normal = await launch(home,env,'host',args,async () => false);
  expect(normal.handoff.status).toBe('not_required');
  expect(normal.port,normal.output).toBeDefined();
  const source = async (port:string|undefined) => {
    const response = await fetch(`http://127.0.0.1:${port}/api/backup`,{
      headers:{authorization:'Bearer fixture','x-pi-coffee-actor':'fixtureadmin'},
    });
    expect(response.status).toBe(200);
    return (await response.json()).nativeSource;
  };
  expect(await source(normal.port)).toMatchObject({known:false,reason:'unmanaged_writer'});
  await normal.stop();
  const renewed = await launch(home,env,'host',['--requalify-personal-fd=3'],async () => true);
  expect(renewed.port,renewed.output).toBeDefined();
  expect(renewed.handoff.status).toBe('confirmed');
  expect(await source(renewed.port)).toMatchObject({known:true,requalifiedAt:expect.any(Number)});
  expect(await readFile(marker,'utf8')).toBe(warning);
},95000);

it.skipIf(!process.env.PI_COFFEE_TEST_CODEX_ROOT)('limits native login material to the authorized personal site through the actual external Host',async()=>{
  const {codexFixture}=await import('./codex-recovery-fixture.js');
  const {SessionManager}=await import('@earendil-works/pi-coding-agent');
  const {Workspaces}=await import('../src/host/workspaces.js');
  const {sha}=await import('../src/host/restore-files.js');
  const f=await codexFixture({personalConfiguration:true}),home=f.root;
  cleanup.push(()=>rm(home,{recursive:true,force:true}));
  const agent=join(home,'pi'),native=join(home,'sessions','bob');
  for(const dir of [agent,native])await mkdir(dir,{recursive:true,mode:0o700});
  const bob=new Workspaces(join(home,'bob','projects'));
  const task=await bob.createChatConversation('pi-task');
  SessionManager.create(task.cwd,native,{id:task.id}).appendMessage({role:'user',content:'original',timestamp:1});
  const piLogin='{"fixture":"private-pi-only"}',codexLogin='{"fixture":"private-codex-only"}';
  await writeFile(join(agent,'AGENTS.md'),'original',{mode:0o600});
  await writeFile(join(agent,'auth.json'),piLogin,{mode:0o600});
  await writeFile(join(f.home,'auth.json'),codexLogin,{mode:0o600});
  const binding=(login:string,userId:number)=>({login,userId,gitEmail:login+'@example.test',token:'fixture-'+login});
  const accounts=join(home,'accounts.json');
  await writeFile(accounts,JSON.stringify({version:1,accounts:{alice:binding('alice',1),bob:binding('bob',2)}}));
  await writeFile(join(home,'release.json'),JSON.stringify({version:'2.1.2',sourceCommit:'a'.repeat(40)}));
  const env={PI_COFFEE_WORKDIR:home,PI_COFFEE_PERSONAL_BACKUP:'1',PI_COFFEE_BACKUP_USERS:'alice,bob',
    PI_COFFEE_BACKUP_ROOT:join(home,'controls'),PI_COFFEE_BACKUP_CLI:join(home,'fixture-rust'),
    PI_COFFEE_BACKUP_PLUGIN_ROOT:join(home,'plugin'),PI_COFFEE_RELEASE_DIR:home,PI_COFFEE_GITEA_ACCOUNTS_FILE:accounts,
    PI_COFFEE_CODEX_HOME:f.home,CODEX_SQLITE_HOME:f.sql,PI_COFFEE_GITEA_BACKUP_PROFILE:join(home,'profile'),
    PI_COFFEE_CODEX_BIN:join(process.env.PI_COFFEE_TEST_CODEX_ROOT!,'node_modules/.bin/codex')};
  const first=await launch(home,env);
  expect(first.port,first.output).toBeDefined();
  const call=async(port:string|undefined,action:string,request:any)=>{
    const response=await fetch('http://127.0.0.1:'+port+'/api/backup-source',{method:'POST',
      headers:{authorization:'Bearer fixture','x-pi-coffee-user':'fixtureadmin','x-pi-coffee-actor':'fixtureadmin','content-type':'application/json'},
      body:JSON.stringify({action,request})});
    const value=await response.json();
    expect(response.status,value.error).toBe(200);
    return value;
  };
  const capture=async(selection:object)=>{
    const jobId=randomUUID();
    const reply=await call(first.port,'export',{schemaVersion:1,operationId:jobId,format:'coffee-source-bundle-v1',selection});
    expect(reply.state,reply.error?.code).toBe('succeeded');
    const {bundleDirectory,manifestSha256}=reply.result;
    const manifest=JSON.parse(await readFile(join(bundleDirectory,'manifest.json'),'utf8'));
    expect(JSON.stringify([reply,manifest])).not.toContain('private-');
    return {jobId,manifestSha256,materialDirectory:bundleDirectory,manifest};
  };
  for(const selection of [{kind:'account',scope:'alice'},{kind:'tasks',tasks:[{scope:'bob',taskId:task.id}]}]){
    const {manifest}=await capture(selection);
    expect(manifest.objects.some((o:any)=>[sha(piLogin),sha(codexLogin)].includes(o.sha256))).toBe(false);
  }
  const {manifest,...material}=await capture({kind:'all'});
  for(const [scope,content] of [['alice',codexLogin],['bob',piLogin]]){
    const login=manifest.objects.filter((o:any)=>o.sha256===sha(content));
    expect(login).toMatchObject([{scope,category:'coffee-config'}]);
  }
  await first.stop();
  const operationId=randomUUID(),extractionId=randomUUID(),repositoryId='a'.repeat(64);
  const locks=join(env.PI_COFFEE_BACKUP_PLUGIN_ROOT,'repository-runtime','recovery-pin-locks');
  await mkdir(locks,{recursive:true,mode:0o700});
  await writeFile(join(locks,extractionId+'.lock'),'',{mode:0o600});
  const replies={
    describe:{name:'@pi-coffee/backup',version:'test',apiVersion:1,
      capabilities:{hostBundleFormats:['coffee-source-bundle-v1'],operationLookup:true,durableRestorePins:true}},
    'gitea-status':{operationId,id:operationId,jobId:randomUUID(),scopes:['alice','bob'],mode:'missing-only',state:'completed',
      digest:'d'.repeat(64),snapshotId:'b'.repeat(64),repositoryId,manifestSha256:'c'.repeat(64),serviceVersion:'1.27.3',
      publicationComplete:true,serviceState:'healthy',serviceCovered:true,actions:[{conflict:false}]},
    'retention-status':{pins:[{operationId:extractionId,extractionId,jobId:material.jobId,manifestSha256:material.manifestSha256,
      snapshotId:'e'.repeat(64),repositoryId,outputSha256:sha(material.materialDirectory),state:'succeeded',
      extracted:true,released:false,scopes:['alice','bob'],createdAt:new Date().toISOString()}]},
  };
  await writeFile(env.PI_COFFEE_BACKUP_CLI,`#!/usr/bin/env node
const answer=${JSON.stringify(replies)}[process.argv[2]];
if(!answer)process.exit(1);
console.log(JSON.stringify(answer));`,{mode:0o700});
  // Preserve the old fixture trees and leave a healthy file in each native
  // configuration. Only the two missing logins may be populated by recovery.
  const config=join(f.home,'config.toml');
  const fresh=(await readFile(config,'utf8'))+'\n# current\n';
  await writeFile(config,fresh);
  await writeFile(join(agent,'AGENTS.md'),'current');
  for(const [i,path] of [join(home,'alice'),join(home,'bob'),native,f.sql,join(f.home,'sessions'),
    join(agent,'auth.json'),join(f.home,'auth.json')].entries())await rename(path,join(home,'detached-'+i));
  await mkdir(native,{recursive:true,mode:0o700});
  const second=await launch(home,env);
  expect(second.port,second.output).toBeDefined();
  const plan=await call(second.port,'restore-preview',{schemaVersion:1,operationId,...material,selection:{kind:'all'}});
  expect(plan.state,JSON.stringify(plan)).toBe('staged');
  const active=join(locks,extractionId+'.'+operationId+'.active');
  expect(JSON.parse(await readFile(active,'utf8'))).toEqual({operationId,extractionId});
  const done=await call(second.port,'restore-confirm',{schemaVersion:1,operationId,revision:plan.revision,digest:plan.digest});
  expect(done.state,JSON.stringify(done)).toBe('completed');
  await expect(lstat(active)).rejects.toMatchObject({code:'ENOENT'});
  expect(JSON.stringify([plan,done])).not.toContain('private-');
  expect(await readFile(join(agent,'auth.json'),'utf8')).toBe(piLogin);
  expect(await readFile(join(f.home,'auth.json'),'utf8')).toBe(codexLogin);
  expect(await readFile(config,'utf8')).toBe(fresh);
  expect(await readFile(join(agent,'AGENTS.md'),'utf8')).toBe('current');
},180000);
