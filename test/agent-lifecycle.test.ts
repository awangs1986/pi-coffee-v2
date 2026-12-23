import {it,expect,vi} from 'vitest';
import {HostSession} from '../src/host/session.js';
import type {AgentSession} from '../src/host/agent-adapter.js';

it('does not re-arm idle retirement on a late socket close while the plugin drains',async()=>{
  vi.useFakeTimers();
  const draining=Promise.withResolvers<void>(),release=Promise.withResolvers<void>();
  const adapter={
    onEvent:()=>()=>{},
    getState:async()=>({isStreaming:false}),
    async stop(){draining.resolve();await release.promise;}
  } as unknown as AgentSession;
  const session=new HostSession({factory:{create:async()=>adapter,list:async()=>[],delete:async()=>false},
    idleTimeoutMs:600000,onIdle:vi.fn()});
  const sink={send:vi.fn()};
  try{
    await session.start();
    session.attach(sink);
    session.detach(sink);
    expect(vi.getTimerCount()).toBe(1);
    session.attach(sink);
    const closed=session.stop();
    await draining.promise;
    session.detach(sink);
    release.resolve();
    await closed;
    expect(vi.getTimerCount()).toBe(0);
  }finally{release.resolve();vi.useRealTimers();}
});
