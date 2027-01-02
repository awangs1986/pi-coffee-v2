import {createHash} from 'node:crypto';
import {createContext, SourceTextModule, runInContext} from 'node:vm';

const context = createContext(Object.create(null), {codeGeneration: {strings: false, wasm: false}});
let nonce: string | undefined;
process.on('disconnect', () => process.exit(0));
process.on('message', async (message: any) => {
  try {
    const {id, kind} = message;
    if (kind === 'start' && !nonce) {
      nonce = message.nonce;
      const source = message.source;
      const module = new SourceTextModule(source, {context});
      await module.link(() => { throw Error('Standalone Host policy required'); });
      await module.evaluate({timeout: 3000});
      const {hostProtocol, HostBusiness, historyPageEntries} = module.namespace as any;
      if (hostProtocol !== 1 || typeof HostBusiness !== 'function') throw Error();
      if (historyPageEntries !== undefined && !Number.isSafeInteger(historyPageEntries)) throw Error();
      context.policy = new HostBusiness();
      const hash = createHash('sha256').update(source).digest('hex');
      process.send!({id, nonce, value: {hostProtocol, hash, pid: process.pid, historyPageEntries}});
      return;
    }
    if (!nonce || message.nonce !== nonce || kind !== 'decide') throw Error();
    // Only primitives cross into the policy context. Never pass a manager
    // object, callback, environment or request body to replaceable code.
    context.input = JSON.stringify(message.operation);
    const value = runInContext(`(() => {
      const result = policy.decide(Object.freeze(JSON.parse(input)));
      if (!result || Reflect.ownKeys(result).length !== 1 || !Object.hasOwn(result,'admit')) return null;
      return result.admit;
    })()`, context, {timeout: 3000});
    if (typeof value !== 'boolean') throw Error();
    process.send!({id, nonce, value});
  } catch { process.exit(1); }
});
