import {cleanRosterTemp} from './fixtures/mishu-windows.js';
import {chmod, link, lstat, mkdtemp, rename, symlink} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {expect, it, vi} from 'vitest';
import {HostServer} from '../src/host/server.js';
import {Workspaces} from '../src/host/workspaces.js';
import {begin, post} from './fixtures/mishu-wechat.js';

// All filesystem fixtures are beneath a fresh, private temporary directory.
// Close the actual writer before changing a fixture or testing its recovery.
async function reopen(prepare:(root:string)=>Promise<void>, verify:(response:Response, root:string)=>Promise<void>) {
  const temp = await mkdtemp(join(tmpdir(),'coffee-roster-'));
  const projects = join(temp,'projects'), root = join(projects,'.coffee','mishu');
  const start = async () => {
    const workspaces = new Workspaces(projects);
    const host = new HostServer({token:'fixture',port:0,workspaces,mishuEnabled:true,
      factory:{list:async()=>[],create:async()=>{throw Error('Unexpected native start');}}});
    await host.start();
    return {host,workspaces};
  };
  try {
    const first = await start();
    try {
      await first.workspaces.createChatConversation('A');
      await begin(first.host,'A');
    } finally {await first.host.close();}
    await prepare(root);
    const second = await start();
    try {
      await verify(await post(second.host,{action:'openRoster',operationId:'enable'}),root);
    } finally {await second.host.close();}
  } finally {await cleanRosterTemp(temp);}
}

it.skipIf(process.platform==='win32').each([
  {path:'.',mode:0o755},
  {path:'r1',mode:0o755},
  {path:'writer.sqlite',mode:0o666},
  {path:'r1/roster.sqlite',mode:0o666},
  {path:'..',mode:0o777},
])('refuses unsafe existing MISHU storage at $path without changing its permissions',async ({path,mode})=>{
  await reopen(root=>chmod(join(root,path),mode),async (response,root)=>{
    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({error:'MISHU roster unavailable'});
    expect((await lstat(join(root,path))).mode & 0o777).toBe(mode);
  });
});

it.runIf(process.platform==='linux')('refuses a roster reopened under a different effective OS identity',async ()=>{
  // Simulate only the OS identity lookup in this test process. Neither
  // the real process identity nor ownership of any file changes.
  const identity = vi.spyOn(process,'geteuid');
  try {
    await reopen(async root=>{identity.mockReturnValue((await lstat(root)).uid+1);},
      async response=>{expect(response.status).toBe(409);});
  } finally {identity.mockRestore();}
});

it.skipIf(process.platform==='win32')('opens old owner-only directories with 0644 databases but creates new files as 0600',async ()=>{
  const names = ['writer.sqlite','r1/roster.sqlite'];
  await reopen(async root=>{
    for (const name of names) {
      const file = join(root,name);
      expect((await lstat(file)).mode & 0o777).toBe(0o600);
      await chmod(file,0o644);
    }
  },async (response,root)=>{
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({revision:1,committedRevision:1,selectedIds:['A']});
    for (const name of names) expect((await lstat(join(root,name))).mode & 0o777).toBe(0o644);
  });
});

it.skipIf(process.platform==='win32').each([
  'r1','r1/roster.sqlite','writer.sqlite',
])('refuses an existing symlink at %s',async path=>{
  await reopen(async root=>{
    const original = join(root,path);
    await rename(original,original+'.saved');
    await symlink(original+'.saved',original);
  },async response=>{expect(response.status).toBe(409);});
});

it.each(['r1/roster.sqlite','writer.sqlite'])('refuses a second hard link to %s',async name=>{
  await reopen(root=>link(join(root,name),join(root,'other.sqlite')),
    async response=>{expect(response.status).toBe(409);});
});

it.skipIf(process.platform==='win32')('refuses a linked SQLite sidecar before recovering a private roster',async ()=>{
  await reopen(root=>symlink(join(root,'absent'),join(root,'r1','roster.sqlite-wal')),
    async response=>{expect(response.status).toBe(409);});
});
