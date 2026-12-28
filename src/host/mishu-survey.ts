import {clean, type MishuInquiries} from './mishu-inquiry.js';
import {randomBytes} from 'node:crypto';
import type {DatabaseSync} from 'node:sqlite';
import type {Member, RosterStore, Secretary, Selection} from './mishu-roster-store.js';
import type {Conversation, Workspaces} from './workspaces.js';
import {activeWatch} from './mishu-watch-conditions.js';
import {isWechatRequest} from './mishu-wechat-inbox.js';

type Facts=Awaited<ReturnType<MishuInquiries['observe']>>;
interface Item extends Facts {
  id:string; title:string; engine:string; watching:boolean;
  status:ReturnType<MishuInquiries['status']>; contact?:string; model?:string;
}
interface Subject {target:Member; item:Item; answer?:Awaited<ReturnType<MishuInquiries['readyAnswer']>>}
export interface Review {
  rows:{target:Member; item:Item}[];
  heading:string;
  token?:string;
}
type BatchNotice = 'approved'|'stopped'|'uncertain';
type MemberNotice = 'waiting'|'queued';
export interface SurveyCore {
  surveyIntent(text:string):{action:'review'}|{action:'approve'|'stop';token:string}|undefined;
  surveyReport(items:Item[],token?:string):string;
  surveyContactPlan(candidates:readonly {model?:string}[]):('ask'|'approval'|'model')[];
  surveyNotice(event:{kind:'heading';askedAt:string;reportedAt:string}|{kind:'unavailable'}|
    {kind:BatchNotice;token:string}|{kind:MemberNotice;token:string;id:string}):string;
}
interface Request {
  source:Secretary; requestId:string; original:string; askedAt:string;
  active:()=>boolean;
  onReview?:(db:DatabaseSync,review:Review)=>void;
}
type Directory={id:string;title:string;binding:string}[];
interface Candidate {target:Member; title:string; model:string}
interface Offer {token:string; requestId:string; original:string; members:Candidate[]}
interface Job {offer:Offer; approvedBy:string; stop?:()=>void}

// A snapshot belongs to one authenticated request. No live directory entry
// can take a removed member's place, including another epoch of the same ID.
export class MishuSurveys {
  private running?:Job;
  private pending=new Set<Promise<void>>();
  constructor(private readonly store:RosterStore, private readonly workspaces:Workspaces,
    private readonly core:SurveyCore, private readonly inquiries:MishuInquiries,
    private readonly current:(member:Member)=>Promise<Conversation|undefined>,
    private readonly serial:<T>(fn:()=>Promise<T>)=>Promise<T>, private readonly enabled:()=>boolean) {}

  private async check(req:Request,target:Member) {
    const task=await this.current(target);
    const source=await this.current(req.source);
    const state=this.store.read();
    if (!task || !source || !this.enabled() || !req.active() ||
        state.source?.id!==req.source.id || state.source.binding!==req.source.binding ||
        !state.targets.some(t=>t.id===target.id && t.binding===target.binding && t.epoch===target.epoch))
      throw Error('Survey member no longer active');
    return task;
  }

  private write<T>(fn:(db:DatabaseSync)=>T) {
    const release=this.workspaces.backupWriterFence?.beginWriter('platform');
    try {return fn(this.store.assignmentStorage());} finally {release?.();}
  }

  async review(req:Request,state:Selection,directory:Directory) {
    const subjects:Subject[]=[];
    // Up to ten passive reads. Bound the pressure on native history workers
    // and keep all observations ahead of any potentially active inquiry.
    for (const target of state.targets) {
      const row=directory.find(r=>r.id===target.id && r.binding===target.binding);
      if (!row) continue;
      const check=()=>this.check(req,target);
      const task=await check().catch(()=>undefined);
      if (!task) continue;
      let model:string|undefined;
      const facts=await this.inquiries.observe(task,check,value=>{model=value;})
        .catch(()=>({entries:[],gap:'unknown',truncated:false}));
      subjects.push({target,item:{...facts,id:task.id,title:clean(row.title),engine:task.engine??'pi',model,
        watching:activeWatch(target.watch),status:this.inquiries.status(task)}});
    }
    const missing:Subject[]=[];
    for (const subject of subjects) {
      const {item,target}=subject;
      if (item.gap && item.gap!=='unknown' && item.engine==='pi' &&
          await this.check(req,target).catch(()=>undefined) && await this.inquiries.available(item.id).catch(()=>false))
        missing.push(subject);
    }
    const plan=this.core.surveyContactPlan(missing.map(({item})=>({model:item.model})));
    // An advisory plan can never bypass the Host's batch approval gate.
    if (missing.length===1 && plan[0]==='ask') {
      const {target,item}=missing[0];
      const check=()=>this.check(req,target);
      item.contact=await this.inquiries.ask({source:req.source,target,title:item.title,
        requestId:req.requestId,original:req.original},check).catch(()=>'unavailable');
      if (item.contact==='waiting') {
        const answer=await this.inquiries.readyAnswer(req.source.id,req.requestId,target.id).catch(()=>undefined);
        if (answer) {
          missing[0].answer=answer;
          item.entries=[answer.fact];
          item.contact=undefined;
          item.gap=undefined;
        }
      }
    } else {
      for (const [i,{item}] of missing.entries()) {
        const proposed=plan[i];
        item.contact=proposed==='approval' && item.model ? 'approval' : proposed==='model' ? 'model' : 'unavailable';
      }
    }
    // While evidence was being read, the user could edit the roster. Only
    // serialize the final recheck and commit with roster edits.
    return this.serial(async()=>{
      const rows:Subject[]=[];
      for (const subject of subjects) {
        const task=await this.check(req,subject.target).catch(()=>undefined);
        if (!task) continue;
        subject.item.status=this.inquiries.status(task);
        rows.push(subject);
      }
      if (!await this.current(req.source) || !this.enabled() || !req.active()) return;
      const members=rows.flatMap(({target:{id,binding,epoch},item})=>item.contact==='approval' && item.model
        ? [{target:{id,binding,epoch},title:item.title,model:item.model}]:[]);
      const token=members.length ? randomBytes(6).toString('hex') : undefined;
      const at=new Date().toISOString();
      const heading=this.core.surveyNotice({kind:'heading',askedAt:req.askedAt,reportedAt:at});
      const text=heading+this.core.surveyReport(rows.map(s=>s.item),token);
      const first=rows[0]?.target;
      if (!first) return {text,rows};
      let collect:(()=>void)|undefined;
      const published=this.write(()=>this.store.publishReport({secretaryId:req.source.id,targetId:first.id,epoch:first.epoch,
        factKey:'survey:'+req.requestId,requestId:req.requestId,text,at},(db,inserted)=>{
        for (const row of rows) row.answer?.checkpoint(db);
        if (inserted) {
          req.onReview?.(db,{heading,rows,token});
          // The durable secretary report releases replies on both channels,
          // independently of the foreground model's acknowledgment.
          collect=this.inquiries.reportReady(db,req.source.id,req.requestId);
        }
        if (!token) return;
        db.exec(`CREATE TABLE IF NOT EXISTS survey_batches (
          token TEXT PRIMARY KEY, secretary TEXT NOT NULL, binding TEXT NOT NULL,
          requestId TEXT NOT NULL, original TEXT NOT NULL, members TEXT NOT NULL,
          state TEXT NOT NULL, approvedBy TEXT, stoppedBy TEXT, UNIQUE(secretary,requestId)
        )`);
        db.prepare(`INSERT INTO survey_batches (token,secretary,binding,requestId,original,members,state)
          VALUES (?,?,?,?,?,?,'pending')`).run(token,req.source.id,req.source.binding,req.requestId,req.original,JSON.stringify(members));
      }));
      if (published) {
        collect?.();
        return {text,rows};
      }
    });
  }

  // The public code is a reference, never an authorization. The caller
  // authenticates a new direct user turn and the complete approval text.
  async control(req:Request,token:string,action:'approve'|'stop') {
    const db=this.store.assignmentStorage();
    if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='survey_batches'").get()) return;
    const row=db.prepare('SELECT * FROM survey_batches WHERE token=? AND secretary=? AND binding=?')
      .get(token,req.source.id,req.source.binding);
    if (!row || !await this.current(req.source) || !req.active() || !this.enabled()) return;
    const offer:Offer={token,requestId:String(row.requestId),original:String(row.original),members:JSON.parse(String(row.members))};
    if (action==='stop') {
      const stopped=this.write(storage=>storage.prepare(`UPDATE survey_batches SET state='stopped',stoppedBy=?
        WHERE token=? AND state IN ('pending','running')`).run(req.requestId,token));
      if (!stopped.changes) return;
      if (this.running?.offer.token===token) this.interrupt();
      await this.inquiries.stopPending(req.source.id,offer.requestId,offer.members.map(m=>m.target));
      return this.notice(req,offer,'stopped');
    }
    if (this.running || offer.members.length>10) return;
    // Exactly one user approval consumes this finite scope, even on reconnect.
    // No execution lease survives a Host restart. Replays never launch work.
    const approved=this.write(storage=>storage.prepare(`UPDATE survey_batches SET state='running',approvedBy=?
      WHERE token=? AND state='pending'`).run(req.requestId,token));
    if (!approved.changes) return;
    const job:Job={offer,approvedBy:req.requestId};
    this.running=job;
    const accepted=await this.notice(req,offer,'approved');
    const pending=this.run(job,req.source).catch(()=>{console.warn('MISHU survey admission stopped.');})
      .finally(()=>{if (this.running===job) this.running=undefined;this.pending.delete(pending);});
    this.pending.add(pending);
    return accepted;
  }

  private async notice(req:Request,offer:Offer,kind:BatchNotice|MemberNotice,member?:Candidate) {
    for (const {target} of member?[member]:offer.members) {
      if (!await this.check(req,target).catch(()=>undefined)) continue;
      const text=this.core.surveyNotice(kind==='waiting'||kind==='queued'
        ? {kind,token:offer.token,id:target.id} : {kind,token:offer.token});
      this.write(()=>this.store.publishReport({secretaryId:req.source.id,targetId:target.id,epoch:target.epoch,
        factKey:'batch:'+req.requestId+':'+kind,requestId:offer.requestId,text,at:new Date().toISOString()}));
      return text;
    }
  }

  private async run(job:Job,source:Secretary) {
    const {offer}=job;
    const active=()=>this.running===job && this.enabled();
    const req={source,requestId:offer.requestId,original:offer.original,askedAt:'',active};
    let state='finished';
    for (const member of offer.members) {
      if (!active()) return;
      const {target,title,model}=member;
      const check=()=>this.check(req,target);
      if (!await check().catch(()=>undefined)) continue;
      let done!:(verified:boolean)=>void;
      const reply=new Promise<boolean>(resolve=>{done=resolve;});
      job.stop=()=>done(false);
      const contact=await this.inquiries.ask({source,target,title,requestId:req.requestId,original:req.original,
        approval:{model,active,done}},check).catch(()=>'unavailable');
      // The original first report is committed before an offer can be accepted.
      this.inquiries.foregroundEnded(source.id,req.requestId,true);
      if (!active()) return;
      const sent=contact==='waiting',queued=contact==='permission'||contact==='queued';
      if (sent || queued) {
        await this.notice(req,offer,sent?'waiting':'queued',member);
        if (await reply) continue;
      }
      if (!active()) return;
      if (!await check().catch(()=>undefined)) continue;
      state='stopped';
      await this.notice(req,offer,'uncertain',member);
      break;
    }
    if (active()) this.write(db=>db.prepare("UPDATE survey_batches SET state=? WHERE token=? AND state='running'").run(state,offer.token));
  }

  private interrupt() {
    this.running?.stop?.();
    this.running=undefined;
  }

  unbound() {
    const job=this.running;
    if (job && (isWechatRequest(job.offer.requestId) || isWechatRequest(job.approvedBy))) this.interrupt();
  }

  async close() {
    this.interrupt();
    await Promise.all(this.pending);
  }
}
