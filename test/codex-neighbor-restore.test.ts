import {execFileSync} from 'node:child_process';
import {rm,stat} from 'node:fs/promises';
import {join} from 'node:path';
import {expect,it} from 'vitest';
import {codexStore} from '../src/host/codex-recovery.js';
import {preparedCodexRecovery} from './codex-recovery-fixture.js';

const binary=process.env.PI_COFFEE_TEST_RESTIC;

it.skipIf(!binary)('keeps a committed neighboring WAL turn and queue while remapping the restored facts without replay',async()=>{
 let root:string|undefined;
 try{
  // The rollout retains its 0.159.1 header after upgrading the stores to
  // 0.177.3. The recovered thread and the new disk both use SQLite row 71.
  const f=await preparedCodexRecovery(binary!,{
   cliVersion:'0.177.3',
   populate:async source=>{
    root=source.root;
    execFileSync('/usr/bin/python3',['-c',`import sqlite3,sys
with sqlite3.connect('turn_metadata_1.sqlite') as db:
 db.execute("INSERT INTO turns(id,rollout,turn_id,position) VALUES(71,?,'saved',1)",(sys.argv[1],))
 db.execute("INSERT INTO facts(turn,ordinal,fact_index,item_id) VALUES(71,1,0,'saved-fact')")
with sqlite3.connect('queue_1.sqlite') as db:
 db.execute("INSERT INTO queued_items VALUES('old',?,'{}',1,1,1)",(sys.argv[1],))
`,source.id],{cwd:source.sql});
   },
   lose:async target=>{
    // Simulate the last native writer exiting after COMMIT but before its WAL
    // was checkpointed. The main file still contains the old task's rows.
    execFileSync('/usr/bin/python3',['-c',`import os,sqlite3
with sqlite3.connect('queue_1.sqlite') as q:
 q.execute("INSERT INTO queued_items VALUES('new','neighbor','{}',1,1,1)")
db=sqlite3.connect('turn_metadata_1.sqlite')
assert db.execute('PRAGMA journal_mode=WAL').fetchone()==('wal',)
db.execute('PRAGMA wal_autocheckpoint=0')
db.execute('DELETE FROM facts')
db.execute('DELETE FROM turns')
db.execute("INSERT INTO turns(id,rollout,turn_id,position) VALUES(71,'neighbor','live',1)")
db.execute("INSERT INTO facts(turn,ordinal,fact_index,item_id) VALUES(71,1,0,'live-fact')")
db.commit()
os._exit(0)
`],{cwd:target.sql});
    expect((await stat(join(target.sql,'turn_metadata_1.sqlite-wal'))).size).toBeGreaterThan(32);
   }
  });
  const restored=await f.restore.operate('fixtureadmin',f.plan.id,{action:'publish',revision:1,digest:f.plan.digest});
  expect(restored.state).toBe('completed');
  const {databases}=await codexStore({operation:'snapshot',home:f.home,sqliteHome:f.sql,cliVersion:'0.177.3'});
  const {turns,facts}=databases['turn_metadata_1.sqlite'].tables;
  expect(turns).toHaveLength(2);
  const saved=turns.find(row=>row.rollout===f.id);
  expect(saved).toMatchObject({turn_id:'saved'});
  expect(saved!.id).not.toBe(71);
  expect(turns).toContainEqual(expect.objectContaining({id:71,rollout:'neighbor',turn_id:'live'}));
  expect(facts).toHaveLength(2);
  expect(facts).toContainEqual(expect.objectContaining({turn:71,item_id:'live-fact'}));
  expect(facts).toContainEqual(expect.objectContaining({turn:saved!.id,item_id:'saved-fact'}));
  expect(databases['queue_1.sqlite'].tables.queued_items).toMatchObject([{id:'new',thread_id:'neighbor'}]);
 }finally{if(root)await rm(root,{recursive:true,force:true});}
},90000);
