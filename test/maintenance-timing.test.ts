import {expect, it} from 'vitest';
import {maintenanceTiming} from '../scripts/lib/maintenance-timing.mjs';

it('shows a failed handoff without claiming a listener, business availability or verification', async () => {
  const events: any[] = [];
  let now = 100;
  const timing = maintenanceTiming((event: unknown) => { events.push(event); }, () => now);
  expect(await timing.measure('taskWait', async () => { now += 200; return 'idle'; })).toBe('idle');
  await timing.measure('webExit', async () => { now += 50; });
  await timing.measure('hostExit', async () => { now += 25; });
  await timing.measure('firstCheck', async () => { now += 10; });
  const error = Error('private operator details');
  await expect(timing.measure('handoff', async () => { now += 15; throw error; })).rejects.toBe(error);
  expect(events[0].timings.taskWait).toEqual({status:'running', elapsedMs:null, attempts:1});
  expect(events.at(-1)).toEqual({event:'maintenance_timing', stage:'handoff', timings:{
    taskWait:{status:'completed', elapsedMs:200, attempts:1},
    webExit:{status:'completed', elapsedMs:50, attempts:1},
    hostExit:{status:'completed', elapsedMs:25, attempts:1},
    firstCheck:{status:'completed', elapsedMs:10, attempts:1},
    handoff:{status:'failed', elapsedMs:15, attempts:1},
    listen:{status:'unknown', elapsedMs:null, attempts:0},
    businessReady:{status:'unknown', elapsedMs:null, attempts:0},
    finalVerification:{status:'unknown', elapsedMs:null, attempts:0},
  }});
  expect(JSON.stringify(events)).not.toContain(error.message);
  await timing.measure('handoff', async () => { now += 35; });
  expect(timing.snapshot().handoff).toEqual({status:'completed', elapsedMs:50, attempts:2});
  expect(events.filter(row => row.stage === 'handoff')[1].timings.handoff.status).toBe('failed');
});

it('blocks a service mutation when the private progress sink cannot accept the start event', async () => {
  const timing = maintenanceTiming(async () => { throw Error('read-only'); });
  let stopped = false;
  await expect(timing.measure('hostExit', async () => { stopped = true; })).rejects.toThrow('read-only');
  expect(stopped).toBe(false);
  expect(timing.snapshot().hostExit).toEqual({status:'failed', elapsedMs:null, attempts:1});
});

it('measures real progress during a check and keeps the final verification distinct from availability', async () => {
  let now = 0;
  const timing = maintenanceTiming(() => {}, () => now);
  await timing.measure('listen', async () => { now += 3; });
  await timing.measure('businessReady', async () => {
    now += 30;
    expect(timing.snapshot().businessReady).toEqual({status:'running', elapsedMs:30, attempts:1});
    now += 20;
  });
  expect(timing.snapshot().finalVerification.elapsedMs).toBeNull();
  await timing.measure('finalVerification', async () => { now += 8; });
  expect(timing.snapshot()).toMatchObject({
    listen:{elapsedMs:3}, businessReady:{elapsedMs:50}, finalVerification:{status:'completed', elapsedMs:8},
  });
});
