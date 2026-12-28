import type {DatabaseSync} from 'node:sqlite';
import {clean} from './mishu-inquiry.js';
import type {Member, Watch} from './mishu-roster-store.js';
import {isWechatRequest} from './mishu-wechat-inbox.js';

export type InterventionCommand = {action:'allow'; id:string; problem:string} | {action:'revoke'; id:string};
export interface InterventionPolicy {
  resolveIntervention(rows:readonly {id:string;title:string}[], selected:readonly string[], text:string):
    InterventionCommand | undefined;
  interventionAtStop(stop:{plan:string;problem:string;detail:string;samePlan:boolean;spent:boolean}):
    {notice:string; work?:string};
  interventionDeliveryNotice(state:'uncertain'|'refused'):string;
}
export interface Permit {
  requestId:string;
  original:string;
  revision:number;
  goalId:string;
  problem:string;
  until?:number;
}

export function editPermit(watch:Watch, command:InterventionCommand, requestId:string, original:string, revision:number) {
  if (command.action === 'revoke') {
    if (!watch.intervention) return false;
    delete watch.intervention;
    return true;
  }
  const plan = watch.goals?.length === 1 && watch.goals[0];
  if (!plan || !plan.objective.trim() || watch.intervention ||
      clean(plan.objective) !== plan.objective || clean(original) !== original) return false;
  watch.intervention = {requestId, original, revision, goalId:plan.id, problem:command.problem, until:watch.until};
  return true;
}

export function currentPermit(db:DatabaseSync, target:Member) {
  const watch = target.watch, permit = watch?.intervention;
  if (!permit || !watch?.goals?.some(g => g.id === permit.goalId) ||
      permit.until !== undefined && Date.now() >= permit.until) return;
  if (isWechatRequest(permit.requestId) && !db.prepare(`SELECT 1 FROM wechat_inbox i JOIN wechat_pair p
      ON i.pairId=json_extract(p.data,'$.id') WHERE i.id=? AND i.conflict=0
      AND NOT COALESCE(json_extract(p.data,'$.reauthenticate'),0)`).get(permit.requestId)) return;
  return permit;
}

// The immutable attempt and the wait report commit together. The same
// secretary request ID joins the original grant, plan and native receipt.
export function interventionForWait(db:DatabaseSync, policy:InterventionPolicy, source:Member, target:Member,
  run:string, detail:string, planId?:string) {
  const permit = currentPermit(db,target), watch = target.watch;
  const goal = watch?.goals?.find(g => g.id === permit?.goalId);
  if (!watch || !permit || !goal) return;
  db.exec(`CREATE TABLE IF NOT EXISTS intervention_attempts (
    secretary TEXT, requestId TEXT, target TEXT, binding TEXT, epoch INTEGER, watchId TEXT,
    goal TEXT, authorizationRevision INTEGER, stoppedRun TEXT, fact TEXT, reason TEXT, attemptedAt TEXT,
    PRIMARY KEY(secretary,requestId)
  )`);
  const spent = !!db.prepare('SELECT 1 FROM intervention_attempts WHERE secretary=? AND requestId=?')
    .get(source.id,permit.requestId);
  const decision = policy.interventionAtStop({plan:goal.objective,problem:permit.problem,detail,
    samePlan:goal.id === planId,spent});
  return {...decision, permit, spent, claim(fact:string) {
    db.prepare('INSERT INTO intervention_attempts VALUES (?,?,?,?,?,?,?,?,?,?,?,?)').run(
      source.id,permit.requestId,target.id,target.binding,target.epoch ?? 0,watch.id,JSON.stringify(goal),
      permit.revision,run,fact,detail,new Date().toISOString());
  }};
}
