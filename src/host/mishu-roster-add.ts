export interface RosterCandidate {id:string; title:string; lastActivityAt:string; engine:string}
interface Candidate extends RosterCandidate {binding:string}
type Request = {action:'add'|'confirm'; id:string} | {action:'choose'; ids:string[]} | {action:'cancel'|'missing'};
export interface RosterAddCore {
  isRosterRequest(text:string):boolean;
  resolveRosterRequest(rows:readonly Candidate[], text:string):Request|undefined;
}
interface Scope {revision:number; channel:string; requestId:string; text:string}
export interface AdditionReceipt {
  state:'added'|'existing'|'choose'|'missing'|'expired'|'cancelled'|'full';
  id?:string;
  candidates?:RosterCandidate[];
  more?:boolean;
}
interface Decision {row?:Candidate; receipt:AdditionReceipt; original?:{requestId:string; text:string}}

// This is a short-lived offer, never an authorization or a membership.
// A restart discards it. Only the presented identities may be confirmed.
export class RosterChoices {
  private pending?:Scope & {rows:Candidate[]; until:number};

  revoke(id:string) {
    if (this.pending?.rows.some(row => row.id === id)) this.pending = undefined;
  }

  resolve(request:Request, scope:Scope, rows:Candidate[]):Decision {
    const choice = this.pending;
    const expired:Decision = {receipt:{state:'expired'}};
    if (request.action === 'confirm') {
      if (!choice || choice.channel !== scope.channel) return expired;
      this.pending = undefined;
      if (choice.revision !== scope.revision || choice.until <= Date.now()) return expired;
      const shown = choice.rows.find(row => row.id === request.id);
      const row = shown && rows.find(t => t.id === shown.id && t.binding === shown.binding && t.title === shown.title);
      if (!row) return expired;
      return {row,receipt:{state:'added',id:row.id},original:{requestId:choice.requestId,text:choice.text}};
    }
    this.pending = undefined;
    if (request.action === 'cancel') return {receipt:{state:'cancelled'}};
    if (request.action === 'add') {
      const row = rows.find(t => t.id === request.id);
      return row ? {row,receipt:{state:'added',id:row.id}} : expired;
    }
    if (request.action === 'choose') {
      const candidates = request.ids.slice(0,10).map(id => rows.find(t => t.id === id)!);
      if (!candidates.length || !candidates.every(Boolean)) return expired;
      this.pending = {...scope,rows:candidates,until:Date.now()+600_000};
      return {receipt:{state:'choose',more:request.ids.length>10,
        candidates:candidates.map(({id,title,engine,lastActivityAt})=>({id,engine,lastActivityAt,
          title:title.length<=160 ? title : title.slice(0,80)+'…'+title.slice(-79)}))}};
    }
    return {receipt:{state:'missing'}};
  }
}
