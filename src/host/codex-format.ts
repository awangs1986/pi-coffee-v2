/** Storage qualification is independent of whether a CLI can start. */
const formats = {
  '0.159.1': {
    adapter: 'codex-0.159.1-sqlx58-history7/coffee-checkpoint-v1',
    kind: 'codex-01591', continuation: 'codex-created-database-01591',
    schema: 'codex-schema-01591.json',
  },
  '0.177.3': {
    adapter: 'codex-0.177.3-sqlx64-history10/coffee-checkpoint-v1',
    kind: 'codex-01773', continuation: 'codex-created-database-01773',
    schema: 'codex-schema-01773.json',
  },
} as const;

export type CodexVersion = keyof typeof formats;
export type CodexPlanKind = typeof formats[CodexVersion]['kind'];

export function codexFormat(version: string) {
  return Object.hasOwn(formats, version) ? formats[version as CodexVersion] : undefined;
}
export function codexPlanFormat(kind: unknown) {
  return Object.values(formats).find(format => format.kind === kind);
}
// A newer CLI can retain an older session_meta header on a resumed rollout.
export function qualifiedRollout(version: string, header: unknown) {
  return !!codexFormat(version) && (version === header || version === '0.177.3' && header === '0.159.1');
}

import {readFile} from 'node:fs/promises';
import {isDeepStrictEqual} from 'node:util';
import type {CodexStoreSnapshot} from './codex-recovery.js';

// Capture and replacement must select the same JSONL bytes, including
// line endings. Never put a neighboring task's text in the projected cut.
export function projectCodexIndex(text:string,ids:ReadonlySet<string>){
  const rows=[];
  for(const line of text.split('\n')){
    if(!line.trim())continue;
    const item=JSON.parse(line);
    const id=item.session_id??item.id;
    if(typeof id!=='string'||!id)return;
    if(ids.has(id))rows.push(line+'\n');
  }
  return rows.join('');
}

/** Verify the sealed schema before creating any restore target. The destination
 * is qualified separately by codex-store.py, including the WAL and FK checks. */
export async function qualifiedCodexSnapshot(snapshot: CodexStoreSnapshot) {
  const format=codexFormat(snapshot.cliVersion);
  if (!format || snapshot.schemaVersion!==1 || !snapshot.databases?.['state_5.sqlite']) return false;
  if (snapshot.cliVersion==='0.177.3' && (!snapshot.databases['turn_metadata_1.sqlite'] || !snapshot.databases['thread_history_1.sqlite'])) return false;
  const schemas=JSON.parse(await readFile(new URL('./'+format.schema,import.meta.url),'utf8'));
  return Object.entries(snapshot.databases).every(([name,db])=>{
    if(!Object.hasOwn(schemas,name))return false;
    const {tables,...spec}=db;
    if(!isDeepStrictEqual(spec,schemas[name]))return false;
    const expected=Object.entries(db.schema)
      .filter(([name,sql])=>name!=='_sqlx_migrations' && sql.startsWith('CREATE TABLE'))
      .map(([name])=>name);
    return expected.length===Object.keys(tables).length && expected.every(name=>Array.isArray(tables[name]));
  });
}
