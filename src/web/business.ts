import type {BusinessReleaseObserver} from '../shared/release.js';

export const webProtocol = 1;

/** The only request fields crossing into replaceable Web code. The entry owns
 * all credentials, the Host route, body, actual dispatch and transfer grants. */
export interface WebOperation {
  readonly scope: string;
  readonly method: string;
  readonly path: string;
  readonly skillEngine?: string;
}

export type WebDecision = (
  | {forward: false; status: 404 | 405 | 409; error: string}
  | {forward: true; visibleAgents?: readonly string[]}) & {handlerDigest?: string};

export interface WebHandler extends BusinessReleaseObserver {
  retain?(kind:'bridge'|'transfer'|'request'):()=>void;
  decide(operation: WebOperation): WebDecision | Promise<WebDecision>;
}

/** One release's forwarding rules. No references to the identity service. */
export class WebBusiness implements WebHandler {
  private readonly agents?: readonly string[];

  constructor(agentIds?: readonly string[]) {
    if (agentIds) this.agents = Object.freeze([...new Set(agentIds)]);
  }

  decide({method, path, skillEngine}: WebOperation): WebDecision {
    if (method === 'UPGRADE' && path === '/ws') return {forward: true};
    const engine = /^\/api\/engines\/([a-z][a-z0-9-]{0,49})(?:\/retry)?$/.exec(path)?.[1];
    const engineRead = path === '/api/engines' || Boolean(engine);
    if (method !== 'GET' && (method !== 'POST' || engineRead || path === '/api/runtime')) {
      return {forward: false, status: 405, error: 'Method not allowed'};
    }
    if (this.agents) {
      if (engine && engine !== 'directory' && !this.agents.includes(engine)) {
        return {forward: false, status: 404, error: 'Agent unavailable in this release'};
      }
      if (path === '/api/skills' && method === 'POST' && (!skillEngine || !this.agents.includes(skillEngine))) {
        return {forward: false, status: 409, error: 'Skills are unavailable for this Agent in this release'};
      }
      if (engineRead) return {forward: true, visibleAgents: this.agents};
    }
    return {forward: true};
  }
}
