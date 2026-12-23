import {createHmac, randomBytes, timingSafeEqual} from 'node:crypto';
import {relayDenied} from './conversation-relay.js';

type Source = {scope:string; id:string; generation:string};
export class PeerAccess {
  private readonly key = randomBytes(32);
  private readonly pair:string[];
  constructor(setting = '') {
    this.pair = setting.trim() ? setting.split(',').map(value => value.trim()) : [];
    if (this.pair.length && (this.pair.length !== 2 || new Set(this.pair).size !== 2 ||
        this.pair.some(scope => !/^(default|gitea-[1-9]\d{0,15})$/.test(scope)))) {
      throw Error('PI_COFFEE_COLLABORATION_SCOPES requires two distinct Host scopes');
    }
  }
  partner(scope:string) {
    if (this.pair.includes(scope)) return this.pair.find(member => member !== scope);
  }
  issue(source:Source) {
    if (!this.partner(source.scope)) return;
    const payload = Buffer.from(JSON.stringify(source)).toString('base64url');
    return payload + '.' + this.sign(payload).toString('base64url');
  }
  verify(header:string|undefined):Source {
    const match = /^Bearer ([a-zA-Z0-9_-]{1,4096})\.([a-zA-Z0-9_-]{43})$/.exec(header ?? '');
    if (!match || !timingSafeEqual(this.sign(match[1]), Buffer.from(match[2],'base64url'))) throw relayDenied();
    const source:Source = JSON.parse(Buffer.from(match[1],'base64url').toString());
    if (!this.partner(source.scope)) throw relayDenied();
    return source;
  }
  private sign(payload:string) {return createHmac('sha256', this.key).update(payload).digest();}
}
