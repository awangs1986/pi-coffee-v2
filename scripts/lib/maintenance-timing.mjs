// One recorder per private maintenance job. Its owner binds the operation ID
// and service identities. Only the fixed stage names and durations leave here.
const stages = ['taskWait', 'webExit', 'hostExit', 'firstCheck', 'handoff', 'listen', 'businessReady', 'finalVerification'];

export function maintenanceTiming(publish, now = () => performance.now()) {
  const records = new Map(stages.map(stage => [stage, {
    status: 'unknown', elapsed: null, attempts: 0, started: null,
  }]));
  function snapshot() {
    const at = now();
    return Object.fromEntries([...records].map(([stage, {status, elapsed, started, attempts}]) => [
      stage, {status, attempts, elapsedMs: elapsed === null ? null : Math.round(elapsed + (started === null ? 0 : at - started))},
    ]));
  }
  const report = stage => publish({event: 'maintenance_timing', stage, timings: snapshot()});
  async function measure(stage, work) {
    const record = records.get(stage);
    if (!record || record.status === 'running') throw Error('Invalid maintenance timing stage');
    record.status = 'running';
    record.attempts++;
    let value;
    try {
      // A failed progress write must stop the next action before it begins.
      await report(stage);
      record.elapsed ??= 0;
      record.started = now();
      value = await work();
    } catch (error) {
      if (record.started !== null) record.elapsed += now() - record.started;
      record.started = null;
      record.status = 'failed';
      try { await report(stage); } catch { /* Preserve the primary failure. */ }
      throw error;
    }
    record.elapsed += now() - record.started;
    record.started = null;
    record.status = 'completed';
    await report(stage);
    return value;
  }
  return {measure, snapshot};
}
