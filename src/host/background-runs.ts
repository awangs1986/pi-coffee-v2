import {createHash} from 'node:crypto';
import type {SubagentDetail} from '../shared/protocol.js';

// Independent of the visible parent turn. Only a local handle is retained;
// no tool arguments, objective text or native thread data enter the ledger.
export class BackgroundRuns {
 private runs=new Map<string,string>();
 private children=0;
 private revision=0;
 private goal:boolean|undefined=false;
 private childCountKnown=true;
 updateChildren(count:unknown,rows:SubagentDetail[]|undefined,parent:string){
  this.revision++;
  this.childCountKnown=typeof count==='number'&&Number.isSafeInteger(count)&&count>=0;
  if(!this.childCountKnown)return;
  this.children=count as number;
  if(!this.children){this.runs.clear();return;}
  for(const row of rows??[]){
   if(row.status!=='running'){this.runs.delete(row.id);continue;}
   if(!this.runs.has(row.id)){
    this.runs.set(row.id,createHash('sha256').update(JSON.stringify([parent,row.id,row.startedAt])).digest('hex'));
   }
  }
 }
 updateGoal(goal:unknown){
  this.revision++;
  const status=goal&&typeof goal==='object'&&'status' in goal?goal.status:undefined;
  this.goal=goal===null?false:status==='active'?true:
   ['paused','blocked','usageLimited','budgetLimited','complete'].includes(String(status))?false:undefined;
 }
 snapshot(){
  return {revision:this.revision,known:this.childCountKnown&&this.goal!==undefined,
   children:this.children,runs:[...this.runs.values()],goal:this.goal};
 }
}
