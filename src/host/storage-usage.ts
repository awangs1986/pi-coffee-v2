import {constants,type BigIntStats} from 'node:fs';
import {lstat,open,opendir,readFile,realpath} from 'node:fs/promises';
import {join} from 'node:path';
import {setImmediate} from 'node:timers/promises';
import {sha} from './restore-files.js';
import {taskRepositoryPaths} from './task-repositories.js';
import type {Conversation,Workspaces} from './workspaces.js';
import {StoragePreview} from './storage-preview.js';

type Kind = 'repository'|'workspace'|'attachments'|'artifacts'|'cache'|'task';
type Row = ReturnType<typeof sizes> & {id:string;kind:Kind; name?:string; active?:boolean; branch?:string};
type Task = {id:string;rows:Row[]};
const sizes = () => ({files:0, logicalBytes:0, allocatedBytes:0, sharedFiles:0});
const under = (root:string,path:string) => path === root || path.startsWith(root+'/');
const scans = new Set<Workspaces>();
const unsafe = () => Error('Unsafe storage root');

export async function accountStorage(store:Workspaces, scope:string, signal:AbortSignal, inactive?:(id:string)=>boolean) {
  if (scans.has(store) || scans.size >= 4) return;
  scans.add(store);
  try { return await scan(store,scope,signal,inactive); }
  finally { scans.delete(store); }
}

async function scan(store:Workspaces, scope:string, signal:AbortSignal, inactive?:(id:string)=>boolean) {
  const inventory = store.storageInventory(), deadline = performance.now()+20000;
  const preview=inactive ? new StoragePreview(store,id=>inactive(id)&&!inventory.blocked(id)) : undefined;
  const issues = {links:0,unreadable:0,unsafe:0,unknown:0,changed:0,limited:0};
  const tasks:Task[] = [], total = sizes(), physical = new Set<string>();
  const indexFiles = new Map<string,Task>();
  const mounts = (await readFile('/proc/self/mountinfo','utf8')).trim().split('\n')
    .map(line=>line.split(' ')[4].replace(/\\([0-7]{3})/g,(_,v)=>String.fromCharCode(parseInt(v,8))));
  let visited = 0;
  const available = () => {
    signal.throwIfAborted();
    if (visited < 150000 && performance.now() < deadline) return true;
    issues.limited = 1;
    return false;
  };
  const row = (task:Task,kind:Kind) => {
    const existing = task.rows.find(item=>item.kind === kind);
    if (existing) return existing;
    const fresh = {id:task.id,kind,...sizes()};
    task.rows.push(fresh);
    return fresh;
  };
  const count = (item:Row,info:BigIntStats) => {
    const identity = info.dev+':'+info.ino;
    const logical = Number(info.size), allocated = physical.has(identity) ? 0 : Number(info.blocks)*512;
    if (![total.logicalBytes+logical,total.allocatedBytes+allocated].every(Number.isSafeInteger)) {
      issues.unknown++; return;
    }
    physical.add(identity);
    for (const target of [item,total]) {
      target.files++;
      target.logicalBytes += logical;
      target.allocatedBytes += allocated;
      if (info.nlink > 1n) target.sharedFiles++;
    }
    return allocated;
  };

  // Walk pinned directory descriptors. There is no second path resolution
  // through a parent that may have been exchanged for a symlink mid-scan.
  async function walk(root:string, classify:(relative:string)=>Row|undefined, required:Set<string>, reservation?:Conversation['rootReservation'],
    relative='', path=root, expected?:BigIntStats) {
    if (!available()) return;
    if (!relative && mounts.some(mount=>under(root,mount))) {issues.unsafe++;return;}
    if (relative.split('/').length>48) {issues.limited++;return;}
    const directory = await open(path,constants.O_RDONLY|constants.O_DIRECTORY|constants.O_NOFOLLOW);
    try {
      const before = await directory.stat({bigint:true});
      const anchor = '/proc/self/fd/'+directory.fd;
      if (Number(before.uid)!==process.getuid?.() || await realpath(anchor)!==join(root,relative) ||
          expected && (expected.dev!==before.dev || expected.ino!==before.ino) ||
          reservation && (reservation.dev!==Number(before.dev) || reservation.ino!==Number(before.ino))) throw unsafe();
      required.delete(relative);
      for await (const child of await opendir(anchor)) {
        if (!available()) break;
        if (++visited % 256 === 0) await setImmediate();
        const file=join(anchor,child.name), name=join(relative,child.name);
        try {
          const info=await lstat(file,{bigint:true});
          if (info.isSymbolicLink()) {issues.links++;continue;}
          if (info.dev!==before.dev || Number(info.uid)!==process.getuid?.()) {issues.unsafe++;continue;}
          if (info.isDirectory()) await walk(root,classify,required,undefined,name,file,info);
          else if (info.isFile()) {
            const item=classify(name);
            if (item) {
              const allocated=count(item,info);
              if (preview && allocated!==undefined) await preview.file(item.id,item.kind,root,name,file,info,allocated);
            } else issues.unknown++;
          } else issues.unknown++;
        } catch {signal.throwIfAborted();issues.unreadable++;}
      }
      if ((await directory.stat({bigint:true})).ctimeNs!==before.ctimeNs || await realpath(anchor)!==join(root,relative)) issues.changed++;
    } finally {await directory.close();}
  }

  for (const source of inventory.tasks) {
    if (!available() || tasks.length>=2000) {issues.limited++;break;}
    if (!/^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/.test(source.id)) {issues.unsafe++;continue;}
    const task:Task = {id:source.id,rows:[]};
    tasks.push(task);
    indexFiles.set(sha(scope+'\0'+source.id)+'.sqlite',task);
    try {
      const bundled = Boolean(source.taskRoot);
      const base = bundled ? inventory.taskRoot : source.workspaceKind === 'chat' ? store.chatRoot : join(store.root,'checkouts');
      if (!base || inventory.blocked(source.id)) throw unsafe();
      const root=join(base,source.id), workspace=bundled?join(root,'workspace'):root;
      if (workspace!==source.cwd || bundled && root!==source.taskRoot) throw unsafe();
      await preview?.task(source);
      const repos=new Map<string,Row>();
      const slots=taskRepositoryPaths(source);
      if (!slots.length && source.projectId) slots.push({key:'primary',projectId:source.projectId,branch:source.branch,
        active:true,cwd:workspace,baseBranch:source.branch,lastUsedAt:source.createdAt});
      if (slots.length>64 || slots.length && slots.filter(slot=>slot.active).length!==1) throw unsafe();
      for (const slot of slots) {
        const path=slot.active ? 'workspace' : 'repositories/'+slot.key;
        const name=inventory.projects.get(slot.projectId);
        if (!name || repos.has(path)) throw unsafe();
        const item:Row={id:source.id,kind:'repository',name,active:slot.active,branch:slot.branch,...sizes()};
        repos.set(path,item);
        task.rows.push(item);
      }
      const required = new Set(bundled ? ['workspace',...repos.keys()] : []);
      await walk(root,path=>{
        const relative = bundled ? path : path.startsWith('.pi-coffee/') ? path.slice(11) :
          source.workspaceKind === 'chat' ? path : 'workspace/'+path;
        const [dir, key] = relative.split('/');
        if (dir==='repositories') return repos.get(dir+'/'+key);
        if (dir==='attachments' || !bundled && dir==='inbox') return row(task,'attachments');
        if (dir==='artifacts') return row(task,'artifacts');
        if (dir==='workspace' || !bundled && source.workspaceKind==='chat') {
          if (/(^|\/)\.cache\//.test(relative)) return row(task,'cache');
          return repos.get('workspace') ?? row(task,'workspace');
        }
        return row(task,'task');
      },required,source.rootReservation);
      issues.unknown += required.size;
      if (inventory.blocked(source.id)) issues.changed++;
    } catch {signal.throwIfAborted();issues.unreadable++;}
  }
  const index=join(store.root,'.coffee','conversation-index');
  try {
    await walk(index,name=>{
      const task=indexFiles.get(name.replace(/-(wal|shm|journal)$/,''));
      return task ? row(task,'cache') : undefined;
    },new Set());
  } catch (error) {
    signal.throwIfAborted();
    if ((error as NodeJS.ErrnoException).code!=='ENOENT') issues.unreadable++;
  }
  const rows=await preview?.finish(()=>available() && inventory.current() && !Object.values(issues).some(Boolean));
  if (!inventory.current()) issues.changed++;
  return {measuredAt:new Date().toISOString(),complete:!Object.values(issues).some(Boolean),issues,total,tasks,preview:rows};
}
