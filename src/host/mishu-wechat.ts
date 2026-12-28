import {randomUUID} from 'node:crypto';
import type {DatabaseSync} from 'node:sqlite';
import type {Member, RosterStore, Secretary, Selection} from './mishu-roster-store.js';
import type {Review, SurveyCore} from './mishu-survey.js';
import type {InquiryReceipt, ProgressCore} from './mishu-inquiry.js';
import type {Workspaces} from './workspaces.js';
import type {JsonValue} from '../shared/protocol.js';
import type {HostSession, HostSessionRegistry} from './session.js';
import {completedAnswer, DELIVERY_MESSAGE_KEY} from './answer-deliveries.js';
import {runLifecycle} from '../shared/run-lifecycle.js';
import {field, reply, scanLogin, startLogin, updates, type WechatAccount} from './mishu-ilink.js';
import {expireRoutes, isWechatRequest, ownerBatch, pending, progressScope, receive, recordAnswer, recover, register, retire, status, type Input, type Output, type Pair,
  type QueuedAction, type WechatPolicy} from './mishu-wechat-inbox.js';

interface Login {
  id:string;
  source:Secretary;
  until:number;
  qr:Awaited<ReturnType<typeof startLogin>>;
  account?:WechatAccount;
}

interface StopBrief {waitId?:string; revision:number; readOnly:string}
// An attributed report is authoritative. A model may give a shorter
// answer only if it reproduces the entire unambiguous result verbatim.
export type PhoneAnswer = string | {report:string; compact?:string; stop?:StopBrief};
export interface WechatCore extends WechatPolicy, Pick<ProgressCore,'progressGap'> {
  queuedActionRefusal():string;
  wechatProgressReply(item:Review['rows'][number]['item'], namesake:boolean):PhoneAnswer;
  wechatReplyNotice(event:{kind:'unselected';question:string}|{kind:'correction';answer:string}):string;
}

// One private r1 writer per account. Also reject the same bot in another
// live account on this Host, even if the platform issued another login.
const owners = new Set<string>();
export class MishuWechat {
  private login?:Login;
  private pair?:Pair;
  private timer?:NodeJS.Timeout;
  private expiry?:NodeJS.Timeout;
  private polling?:AbortController;
  private sending?:AbortController;
  private attempts = 0;
  private suspectLogin = false;
  private registry?:HostSessionRegistry;
  private drain?:NodeJS.Timeout;
  private working = false;
  private turn?:{input:Input; session:HostSession; started?:boolean; answer?:ReturnType<typeof completedAnswer>; read?:true};
  constructor(private readonly store:RosterStore, private readonly workspaces:Workspaces,
    private readonly source:()=>Promise<Secretary|undefined>, private readonly enabled:()=>boolean,
    private readonly policy:WechatCore & SurveyCore, private readonly current:(target:Member)=>Promise<boolean>,
    private readonly waitId:(target:Member)=>string|undefined,
    private readonly questions:(texts:Iterable<string>,state:Selection)=>Promise<Map<string,QueuedAction>>,
    private readonly begin:(session:HostSession, input:Input)=>void,
    private readonly withdraw:()=>Promise<void>) {
    // The roster writer can carry only a Host-verified reading through
    // an unrelated watch edit. This proof ends with the foreground turn.
    store.activePhoneRead = () => {
      const pair = this.pair, turn = this.turn;
      if (pair && turn?.read && turn.input.windowId && this.eligible(pair,turn.input,false)) return turn.input;
    };
  }

  attach(registry:HostSessionRegistry) {
    this.registry = registry;
    try {
      const {source} = this.store.read();
      if (!source || !this.enabled()) return;
      const db = this.store.assignmentStorage();
      if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='wechat_pair'").get()) return;
      const saved = db.prepare('SELECT data FROM wechat_pair WHERE singleton=1').get();
      if (!saved) return;
      const pair:Pair = JSON.parse(String(saved.data));
      if (source.id !== pair.source.id || source.binding !== pair.source.binding || !field(pair.id,64) ||
          !field(pair.account.bot,256) || !field(pair.account.user,256) || !field(pair.account.token,8192) ||
          !Number.isSafeInteger(pair.since) || typeof pair.cursor !== 'string' || owners.has(pair.account.bot))
        throw Error('Invalid saved WeChat account');
      const expiresAt = this.write(db => recover(db,this.policy,pair,Date.now()));
      this.bind(pair,expiresAt);
    } catch {console.warn('MISHU WeChat recovery unavailable. Stored receipts retained.');}
  }

  private bind(pair:Pair, expiresAt=Infinity) {
    this.pair = pair;
    owners.add(pair.account.bot);
    this.attempts = 0;
    this.suspectLogin = false;
    this.scheduleExpiry(pair,expiresAt);
    if (pair.reauthenticate) return;
    this.schedule(pair,0);
    this.wake();
  }

  private write<T>(change:(db:DatabaseSync)=>T) {
    const release = this.workspaces.backupWriterFence?.beginWriter('platform');
    try {
      const db = this.store.assignmentStorage();
      db.exec('BEGIN IMMEDIATE');
      try {
        const result = change(db);
        db.exec('COMMIT');
        return result;
      } catch (error) {db.exec('ROLLBACK'); throw error;}
    } finally {release?.();}
  }

  private status() {
    const pair = this.pair, window = pair?.window;
    return {schemaVersion:1,paired:!!pair,reauthenticate:!!pair?.reauthenticate,
      active:!pair?.reauthenticate && !!window && this.policy.wechatActive(window,window.id,Date.now()),
      pairId:pair?.id,lastUserAt:window?.lastUserAt,...(pair ? status(this.store.assignmentStorage(),pair) : {})};
  }

  private async same(source:Secretary) {
    const current = await this.source();
    return !!current && current.id === source.id && current.binding === source.binding && this.enabled();
  }

  async handle(input:Record<string,unknown>) {
    const {action,secretaryId,pairId,verify} = input;
    const source = await this.source();
    if (!this.enabled() || !source || source.id !== secretaryId ||
        Object.keys(input).some(key => !['action','secretaryId'].includes(key) &&
          !(key === 'pairId' && action !== 'wechatLogin' && action !== 'wechatStatus') &&
          !(key === 'verify' && action === 'wechatScan'))) throw Error('Invalid WeChat settings');
    if (action === 'wechatStatus') return this.status();
    if (action === 'wechatUnbind') {
      if (!this.pair || pairId !== this.pair.id) throw Error('Stale WeChat settings');
      this.write(retire);
      this.stop();
      await this.withdraw();
      return this.status();
    }
    if (this.pair) throw Error('Already paired');
    if (action === 'wechatLogin') {
      const qr = await startLogin();
      if (!await this.same(source) || this.pair) throw Error('Secretary changed');
      this.login = {id:randomUUID(),source,until:Date.now()+300_000,qr};
      return {pairId:this.login.id,loginUrl:qr.loginUrl};
    }
    const login = this.login;
    if (!login || login.id !== pairId || login.source.id !== source.id ||
        login.source.binding !== source.binding || Date.now() > login.until) throw Error('Expired login');
    if (action === 'wechatCancel') {this.login = undefined; return this.status();}
    if (action === 'wechatScan') {
      if (login.account) return {state:'scanned',identity:login.account.user};
      if (verify !== undefined && (typeof verify !== 'string' || !/^\d{4,10}$/.test(verify))) throw Error('Invalid code');
      const scan = await scanLogin(login.qr,verify);
      if (!await this.same(source) || login !== this.login || login.account || Date.now() > login.until) throw Error('Expired login');
      if (scan.state === 'expired') this.login = undefined;
      login.account = scan.account;
      return {state:scan.state,identity:scan.account?.user};
    }
    if (action !== 'wechatConfirm' || !login.account || owners.has(login.account.bot)) throw Error('Unconfirmed WeChat owner');
    const pair:Pair = {id:login.id,source,since:Date.now(),account:login.account,cursor:''};
    this.write(db => register(db,pair));
    this.login = undefined;
    this.bind(pair);
    return this.status();
  }

  private schedule(pair:Pair, delay:number) {
    if (this.pair !== pair) return;
    this.timer = setTimeout(() => void this.poll(pair),delay);
    this.timer.unref();
  }

  private scheduleExpiry(pair:Pair, at:number) {
    clearTimeout(this.expiry);
    if (!Number.isFinite(at)) return;
    this.expiry = setTimeout(()=>{
      if (this.pair !== pair) return;
      try {
        const next = this.write(db=>expireRoutes(db,this.policy,pair,Date.now()));
        this.scheduleExpiry(pair,next);
      } catch {
        // A backup fence may temporarily prevent cleanup. Delivery still
        // checks the original window immediately before sending.
        this.scheduleExpiry(pair,Date.now()+60_000);
      }
    }, Math.max(20,Math.min(3_600_001,at-Date.now())));
    this.expiry.unref();
  }

  private async poll(pair:Pair) {
    const controller = this.polling = new AbortController();
    try {
      if (!await this.same(pair.source) || this.pair !== pair) throw Error('Polling suspended');
      const data = await updates(pair.account,pair.cursor,controller.signal);
      if (!await this.same(pair.source) || this.pair !== pair) throw Error('Polling suspended');
      if (data.ret === -14 || data.errcode === -14) {
        if (this.suspectLogin) {
          const paused = {...pair,reauthenticate:true};
          this.write(db => db.prepare('UPDATE wechat_pair SET data=? WHERE singleton=1').run(JSON.stringify(paused)));
          pair.reauthenticate = true;
          return;
        }
        // One error is not proof of credential loss. Confirm with the same
        // committed cursor after backoff. Do not solicit an automatic scan.
        this.suspectLogin = true;
        throw Error('Unconfirmed login state');
      }
      if (data.ret !== 0 || data.errcode) throw Error('iLink unavailable');
      const resumed = this.suspectLogin;
      this.suspectLogin = false;
      if (Array.isArray(data.msgs) && data.msgs.length || data.get_updates_buf && data.get_updates_buf !== pair.cursor) {
        const state = this.store.read();
        const batch = ownerBatch(this.store.assignmentStorage(),pair,data,Date.now());
        // Record receipt even during a directory outage. Never reconstruct
        // a missing authority from the directory seen at delivery.
        const questions = await this.questions(batch.fresh,state).catch(()=>new Map());
        if (!await this.same(pair.source) || this.pair !== pair) throw Error('Polling suspended');
        const {next,expiresAt} = this.write(db => receive(db,this.policy,pair,batch,state.revision,questions));
        Object.assign(pair,next);
        if (expiresAt !== undefined) this.scheduleExpiry(pair,expiresAt);
        this.wake();
      }
      if (resumed) this.wake();
      this.attempts = 0;
      this.schedule(pair,500);
    } catch {
      this.schedule(pair,Math.min(60_000,1000 * 2 ** Math.min(6,this.attempts++)));
    }
  }

  private eligible(pair:Pair, input:Input, checkRevision=true) {
    const now = Date.now();
    return this.pair === pair && !pair.reauthenticate && this.enabled() && input.pairId === pair.id &&
      (!checkRevision || this.store.read().revision === input.revision) &&
      (input.windowId ? this.policy.wechatActive(pair.window,input.windowId,now)
        : now >= input.originalAt && now - input.originalAt <= 3_600_000);
  }

  // Uneditable Host admission. Check it again at the final native call and
  // when the plugin asks the Host to release evidence or carry out a grant.
  permits(id:string, requestId:string, text:string) {
    const pair = this.pair, turn = this.turn;
    return !!turn && !!pair && pair.source.id === id && turn.input.id === requestId &&
      turn.input.text === text && this.eligible(pair,turn.input);
  }

  matchesQuestion(requestId:string, member:Member, action:unknown) {
    const input = this.turn?.input;
    return input?.id === requestId && (!input.progress || action === 'progress' && input.progress === progressScope(member));
  }

  confirmRead(requestId:string, member:Member) {
    const turn = this.turn;
    if (turn?.input.progress && turn.input.id===requestId && turn.input.progress===progressScope(member))
      turn.read = true;
  }

  review(id:string, requestId:string, text:string) {
    const turn = this.turn, pair = this.pair;
    if (!turn || !pair || !this.permits(id,requestId,text)) throw Error('Unauthenticated review');
    // The selection is frozen at admission. The survey verifies each saved
    // membership separately, including after an unrelated roster edit.
    const active = () => this.turn === turn && this.eligible(pair,turn.input,false);
    return {
      askedAt:new Date(turn.input.originalAt).toISOString(),
      active,
      onReview:(db:DatabaseSync, review:Review) => {
        if (!active()) return;
        const rows = review.rows.map(({target:{id,binding,epoch},item}) => {
          // Retain only the evidence this review can display on re-render.
          // An acknowledgement must not evict the last substantive update.
          const entries = item.gap==='unknown' ? [] : item.gap==='missing' ? [
            ...item.entries.filter(e=>e.role==='assistant' && this.policy.progressGap([e])!=='missing').slice(-1),
            ...item.entries.filter(e=>e.role==='user').slice(-1),
          ] : item.entries.slice(-1);
          return {target:{id,binding,epoch},item:{...item,entries}};
        });
        // Commit with the window report. The model's later acknowledgement
        // cannot claim the same input or generate a second direct answer.
        recordAnswer(db,turn.input,JSON.stringify({...review,rows}),undefined,'review');
        this.wake();
      },
    };
  }

  // Only a matched, verified inquiry can supplement its own direct answer.
  // The native receipt, window report and outbox row commit atomically.
  supplement(db:DatabaseSync, receipt:InquiryReceipt, text:string) {
    const pair = this.pair;
    if (!isWechatRequest(receipt.requestId) || !pair || pair.reauthenticate || !this.enabled() ||
        pair.source.id !== receipt.sourceId || pair.source.binding !== receipt.sourceBinding) return;
    // An interrupted direct turn has no committed first answer. Its matched
    // late reply is a separate event. Never replay an attempted delivery.
    const input = db.prepare(`SELECT windowId FROM wechat_inbox
      WHERE id=? AND pairId=? AND context<>'' AND (state='answered' OR
        (?=1 AND state='unknown' AND NOT EXISTS (SELECT 1 FROM wechat_replies WHERE requestId=wechat_inbox.id)))`)
      .get(receipt.requestId,pair.id,Number(receipt.interruptedDirect));
    if (!input?.windowId || !this.policy.wechatActive(pair.window,String(input.windowId),Date.now())) return;
    const target = {id:receipt.targetId,binding:receipt.targetBinding,epoch:receipt.epoch};
    db.prepare(`INSERT OR IGNORE INTO wechat_replies (clientId,requestId,eventId,answer,target,state)
      VALUES (?,?,?,?,?,'pending')`).run(randomUUID(),receipt.requestId,'supplement:'+receipt.id,text,JSON.stringify(target));
    this.wake();
  }

  // Correlate pending user choices with this pairing, even when the
  // subsequent owner is authenticated on the same secretary account.
  choiceChannel(requestId:string) {
    if (this.turn?.input.id === requestId) return this.pair?.id;
  }

  decisionScope(requestId:string) {
    const pair = this.pair, input = this.turn?.input;
    if (pair && input?.id === requestId && input.windowId && this.eligible(pair,input))
      return [pair.id,input.windowId];
  }

  committedEdit(requestId:string, revision:number) {
    if (this.turn?.input.id === requestId && this.turn.input.revision === revision - 1)
      this.turn.input.revision = revision;
  }

  observe(id:string, event:JsonValue) {
    const turn = this.turn;
    if (!turn || id !== turn.session.id || turn.session.currentRequestId !== turn.input.id ||
        !event || typeof event !== 'object' || Array.isArray(event)) return;
    const phase = runLifecycle(event.type);
    if (phase === 'running') turn.started = true;
    if (!turn.started) return;
    const completed = completedAnswer(event);
    if (completed) turn.answer = completed;
    if (phase === 'interrupted' || phase === 'settled' && (event.aborted || event.status && event.status !== 'completed'))
      turn.answer = undefined;
  }

  finish(id:string, requestId:string, settled:boolean, target?:Member, phoneAnswer?:PhoneAnswer) {
    const turn = this.turn;
    if (!turn || turn.input.id !== requestId || id !== turn.session.id) return;
    const native = turn.answer;
    const text = typeof phoneAnswer==='object'
      ? phoneAnswer.compact && native?.text===phoneAnswer.compact ? native.text : phoneAnswer.report
      : phoneAnswer ?? native?.text;
    const stop = typeof phoneAnswer==='object' ? phoneAnswer.stop : undefined;
    const correction = settled && text?.trim() && target && typeof phoneAnswer==='object' &&
      (text!==native?.text || stop!==undefined);
    const commit = (current:boolean) => {
      if (this.turn!==turn) return;
      this.turn = undefined;
      try {
        const {input} = turn;
        const answer = settled && text?.trim()
          ? stop && stop.revision!==this.store.read().revision ? stop.readOnly : text.slice(0,4000)
          : undefined;
        const save = (db:DatabaseSync) => stop && answer
          ? recordAnswer(db,input,JSON.stringify({...stop,answer}),target,'brief')
          : recordAnswer(db,input,answer,target);
        if (correction && answer && answer!==native?.text && current && this.pair &&
            (!stop || stop.waitId && stop.waitId===this.waitId(target))) {
          // Revalidate only the completed answer. The execution grant
          // stays at the original revision for the entire model turn.
          if (turn.read && input.progress===progressScope(target)) {
            const row = this.store.assignmentStorage().prepare(`SELECT revision FROM wechat_inbox
              WHERE state='started' AND id=? AND pairId=? AND windowId=? AND text=? AND progress=?`)
              .get(input.id,input.pairId,input.windowId,input.text,input.progress);
            if (row) input.revision = Number(row.revision);
          }
          if (this.eligible(this.pair,input)) {
            const release = this.workspaces.backupWriterFence?.beginWriter('platform');
            try {
              if (this.store.publishReport({secretaryId:id,targetId:target.id,epoch:target.epoch,
                requestId,factKey:'phone-reply:'+requestId,at:new Date().toISOString(),
                afterMessageKey:native && DELIVERY_MESSAGE_KEY.test(native.key) ? native.key : undefined,
                text:this.policy.wechatReplyNotice({kind:'correction',answer})},save)) return;
            } finally {release?.();}
          }
        }
        this.write(save);
      } finally {this.wake();}
    };
    // A reset can change the native binding without editing the roster.
    // Check it before Coffee's correction as well as before iLink sends.
    // Receipts and intervention notices require the same checks. A gap
    // commits synchronously before its original inquiry can supplement it.
    if (correction && this.pair) {
      void Promise.all([this.current(target),this.same(this.pair.source)])
        .then(([member,source])=>commit(member && source),()=>commit(false))
        .catch(()=>console.warn('MISHU phone answer could not be committed.'));
    } else commit(true);
  }

  private wake(delay=0) {
    if (!this.pair || this.working || this.drain) return;
    this.drain = setTimeout(() => {
      this.drain = undefined;
      this.working = true;
      void this.step().catch(() => 2000).then(again => {
        this.working = false;
        if (again !== undefined) this.wake(again);
      });
    },delay);
    this.drain.unref();
  }

  private async step() {
    const pair = this.pair, registry = this.registry;
    if (!pair || !registry || pair.reauthenticate || this.suspectLogin || !this.enabled() ||
        !await this.same(pair.source) || this.pair !== pair) return;
    const item = pending(this.store.assignmentStorage(),pair);
    if (!item) return;
    if ('clientId' in item) {
      await this.send(pair,item);
      return 0;
    }
    if (this.turn) return;
    if (!this.eligible(pair,item)) {
      this.write(db => db.prepare("UPDATE wechat_inbox SET state='cancelled',text='',context='' WHERE id=?").run(item.id));
      return 0;
    }
    const id = pair.source.id;
    if (await registry.preparationConflict(id)) return 500;
    const question = (await this.questions([item.text],this.store.read())).get(item.text);
    if (!this.eligible(pair,item) || !await this.same(pair.source) || !this.eligible(pair,item)) return 500;
    const claim = (db:DatabaseSync)=>db.prepare("UPDATE wechat_inbox SET state='started' WHERE id=? AND state='pending'").run(item.id).changes;
    const refusal = !question || !item.actionScope || item.actionScope !== question.actionScope ||
      item.progress !== progressScope(question.member) ? this.policy.queuedActionRefusal() : question.refusal;
    if (refusal) {
      this.write(db=>{if (claim(db)) recordAnswer(db,item,refusal);});
      return 0;
    }
    let session:HostSession;
    try {session = await registry.connect(id);}
    catch {
      // A failed native start is terminal for this user input. Never loop
      // through the model launcher while the platform is out of capacity.
      if (this.pair === pair) this.write(db => db.prepare(`UPDATE wechat_inbox SET state='unavailable',text='',context=''
        WHERE id=? AND state='pending'`).run(item.id));
      return 0;
    }
    if (session.isBusy || session.pendingUiRequests.length || !this.eligible(pair,item)) return 500;
    if (!this.write(claim)) return 0;
    this.turn = {input:item,session};
    try {
      await session.preparePrompt(item.id);
      this.begin(session,item);
      // The session owns the model run. Receiving other messages continues
      // even while the model is busy, with only one foreground owner.
      void session.prompt(item.id,item.text).catch(() => this.finish(id,item.id,false));
    } catch {this.finish(id,item.id,false);}
    return 0;
  }

  private async send(pair:Pair, item:Output) {
    const target:Member|undefined = item.target ? JSON.parse(item.target) : undefined;
    const supplement = item.eventId.startsWith('supplement:');
    const brief: (StopBrief & {answer:string})|undefined = item.eventId==='brief' ? JSON.parse(item.answer) : undefined;
    const review:Review|undefined = item.eventId === 'review' ? JSON.parse(item.answer) : undefined;
    const valid = review && await Promise.all(review.rows.map(row=>this.current(row.target)));
    const authorized = (!target || await this.current(target)) && await this.same(pair.source);
    if (this.pair !== pair || this.suspectLogin) return;
    let answer = item.answer;
    const {targets,revision} = this.store.read();
    // A watch may have changed during the asynchronous binding checks.
    // Re-read the pending row only if the transaction advanced this exact
    // direct answer. Nothing has been claimed or handed to the transport.
    if (item.progress && (item.eventId==='direct' || brief) && item.revision!==revision &&
        this.store.assignmentStorage().prepare('SELECT 1 FROM wechat_inbox WHERE id=? AND revision=?')
          .get(item.id,revision)) return;
    const selected = (member:Member) => targets.some(t=>t.id===member.id &&
      t.binding===member.binding && t.epoch===member.epoch);
    if (brief) {
      // A short approval number belongs to the original revision. A
      // still-current stop can survive a different watch without it.
      answer = target && brief.waitId && brief.waitId===this.waitId(target)
        ? brief.revision===revision ? brief.answer : brief.readOnly : '';
    }
    if (review && valid) {
      const rows = review.rows.filter(({target,item},i)=>valid[i] && !!target.epoch &&
        target.id===item.id && selected(target));
      answer = rows.length ? review.heading + this.policy.surveyReport(rows.map(row=>row.item),review.token) : '';
    }
    if (!authorized || !item.context || !answer || target && !selected(target) || supplement && (!target || !item.windowId) ||
        !this.eligible(pair,item,!review && !supplement)) {
      this.write(db => db.prepare("UPDATE wechat_replies SET state='cancelled',answer='' WHERE clientId=?").run(item.clientId));
      return;
    }
    const request = this.sending = new AbortController();
    const claimed = this.write(db => db.prepare("UPDATE wechat_replies SET state='sending',attemptedAt=? WHERE clientId=? AND state='pending'")
      .run(Date.now(),item.clientId));
    if (!claimed.changes) return;
    const state = await reply(pair.account,item.clientId,item.context,answer,request.signal).catch(() => 'unknown');
    if (this.pair === pair) this.write(db => db.prepare("UPDATE wechat_replies SET state=?,finishedAt=?,answer='' WHERE clientId=?")
      .run(state,Date.now(),item.clientId));
  }

  stop() {
    this.login = undefined;
    clearTimeout(this.timer);
    clearTimeout(this.expiry);
    clearTimeout(this.drain);
    this.drain = undefined;
    this.turn = undefined;
    this.polling?.abort();
    this.sending?.abort();
    if (this.pair) owners.delete(this.pair.account.bot);
    this.pair = undefined;
  }
}
