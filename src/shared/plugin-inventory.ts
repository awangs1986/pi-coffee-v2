import {pluginVersion} from './plugin-release.js';

export const dependencies={
  'pi-coffee-harness':['pi'],'pi-coffee-lsp':['pi'],'context-handoff':['pi'],
  'pi-subagents':['pi'],'pi-web-access':['pi'],'pi-goalplus':['pi'],'pi-antigravity':['pi'],
  'pi-xai-oauth':['pi'],'pi-coffee-mishu':['mishu-api-1','secretary-selection'],
  'runner.inspect':['coffee-tools','work-target'],'desktop-runner':['coffee-tools','desktop-authority'],
} as const;
export type InventoryId=keyof typeof dependencies;
const states=['unknown','missing','disabled','selected','conditional','incompatible','emergency','override','unavailable'] as const;
const sources=['workspace','external','builtin','override','unknown'] as const;
const management=['maintenance','controller','unknown'] as const;
export interface PluginInventoryItem {
  id:InventoryId;
  state:typeof states[number];
  installedVersion?:string;
  effectiveVersion?:string;
  source:typeof sources[number];
  scope:'host'|'account'|'session';
  dependencies:readonly string[];
  management:typeof management[number];
  draining?:number;
}

/** Regenerate dependency labels from a fixed vocabulary. No paths, candidate
 * handles, process identifiers, grant material or free-form diagnostics. */
export function publicPluginInventory(value:unknown){
  const body=value as {observedAt?:unknown;plugins?:unknown};
  if(!Array.isArray(body?.plugins)||typeof body.observedAt!=='number'||
     !Number.isSafeInteger(body.observedAt)||body.observedAt<=0)return;
  const plugins:PluginInventoryItem[]=[];
  for(const row of body.plugins.slice(0,32)){
    if(!row||typeof row.id!=='string'||!Object.hasOwn(dependencies,row.id)||
      plugins.some(p=>p.id===row.id))continue;
    const id=row.id as InventoryId;
    const state=states.includes(row.state)?row.state:'unknown';
    plugins.push({id,state,scope:'host',dependencies:dependencies[id],
      installedVersion:pluginVersion(row.installedVersion),
      effectiveVersion:['selected','conditional','override'].includes(state)?pluginVersion(row.effectiveVersion):undefined,
      source:sources.includes(row.source)?row.source:'unknown',
      management:management.includes(row.management)?row.management:'unknown',
      draining:Number.isSafeInteger(row.draining)&&row.draining>=0?row.draining:undefined});
  }
  return {observedAt:body.observedAt,plugins};
}
