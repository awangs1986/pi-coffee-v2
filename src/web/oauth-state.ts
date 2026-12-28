import {createHash} from 'node:crypto';
import {clientAddress} from './client-address.js';

export function digest(value: string) { return createHash('sha256').update(value).digest('hex'); }

export interface LoginGuard<Route=never> {
  revoke(owner:string, routes:Route[], sessions:string[]):Promise<boolean>;
  confirm(session:string):Promise<boolean>;
  ready(owner:string):Promise<boolean>;
}

/** Explicit provider refusal before rotation. A broken connection, malformed
 * response or undocumented status cannot establish this outcome. */
export class RefreshDeferred extends Error {}

interface Claim<T> {
  owner: string;
  expires: number;
  pending?: Promise<T>;
}

/** The stable entry is the sole owner of refresh claims. Keep only a digest
 * after an uncertain or consumed exchange. Never hand one scope's result to
 * a caller from another scope, even if they present the same refresh value. */
export class RefreshClaims<T extends {refreshToken?: string}> {
  private readonly claims = new Map<string, Claim<T>>();

  async redeem(owner: string, token: string, expires: number, exchange: () => Promise<T>): Promise<T> {
    const key = digest(token);
    const known = this.claims.get(key);
    if (known) {
      if (known.owner !== owner || !known.pending) throw Error('refresh_unavailable');
      known.expires = Math.max(known.expires, expires);
      return known.pending;
    }
    if (this.claims.size >= 16384) {
      const now = Date.now();
      for (const [id, row] of this.claims) if (!row.pending && row.expires <= now) this.claims.delete(id);
      if (this.claims.size >= 16384) throw Error('refresh_unavailable');
    }
    const claim: Claim<T> = {owner, expires, pending: Promise.resolve().then(exchange)};
    this.claims.set(key, claim);
    try {
      const next = await claim.pending!;
      // Some providers explicitly retain the current grant on success.
      if (!next.refreshToken || next.refreshToken === token) this.claims.delete(key);
      return next;
    } catch (error) {
      if (error instanceof RefreshDeferred) this.claims.delete(key);
      throw error;
    } finally {
      claim.pending = undefined;
    }
  }
}

interface Attempt {
  expires: number;
  generation: number;
  source?: string;
}

/** Each OAuth flow has a separate table in the resident entry. Claim before
 * the first await. A logout also invalidates an already claimed transaction
 * once the provider tells us which account it belongs to. */
export class OAuthAttempts<T> {
  private readonly pending = new Map<string, T & Attempt>();
  private readonly revocations = new Map<string, number>();
  private generation = 0;

  begin(state: string, payload: T, lifetime: number, now = Date.now(), login?: {peer?:string; previous?:string}) {
    const source = login && digest(clientAddress(login.peer).address ?? 'unknown');
    const previous = login?.previous && digest(login.previous);
    let used=0;
    for (const [id, row] of this.pending) {
      // Restarting a login replaces the browser's outstanding state, even
      // on a shared proxy. Only the socket peer determines the source limit.
      if (row.expires <= now || (id===previous && row.source===source)) this.pending.delete(id);
      else if (row.source===source) used++;
    }
    if (login && (used>=64 || this.pending.size>=1000)) return false;
    if (this.pending.size >= 1000) throw Error('Too many pending authorizations');
    this.pending.set(digest(state), {...payload, source, expires: now + lifetime, generation: this.generation});
    return true;
  }

  claim(state: string, now = Date.now()) {
    const key = digest(state);
    const row = this.pending.get(key);
    this.pending.delete(key);
    return row && row.expires > now ? row : undefined;
  }

  revoke(owner: string) {
    this.revocations.set(owner, ++this.generation);
  }

  current(row: Attempt, owner: string, now = Date.now()) {
    return row.expires > now && row.generation >= (this.revocations.get(owner) ?? 0);
  }
}
