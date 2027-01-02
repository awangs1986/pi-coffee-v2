// The independent worker owns fd 3. Checking the retired group, scheduler,
// native writers and candidate PID remains the worker's responsibility.
export async function confirmHostHandoff(child, verifyStopped) {
  return confirmPrivateRequest(child, verifyStopped, 'host_handoff');
}

// A separate operator decision. A Host handoff callback cannot accept it.
export async function confirmPersonalSource(child, verifyExternalWriters) {
  return confirmPrivateRequest(child, verifyExternalWriters, 'personal_source');
}

// Only the maintenance owner can confirm this handback, after it has
// verified the original approval and drained all competing backup writers.
export async function confirmBackupRollback(child, verifyRollback) {
  return confirmPrivateRequest(child, verifyRollback, 'backup_rollback');
}

async function confirmPrivateRequest(child, verifyStopped, purpose) {
  const pipe = child.stdio[3];
  const refused = () => Error('Host handoff was not confirmed');
  if (!child.pid || !pipe?.writable || !pipe.readable || typeof verifyStopped !== 'function') throw refused();
  let pending = '', instance;
  try {
    for await (const bytes of pipe) {
      pending += bytes;
      if (pending.length > 1024) throw refused();
      if (!pending.includes('\n')) continue;
      if (pending.indexOf('\n') !== pending.length - 1) throw refused();
      const message = JSON.parse(pending);
      pending = '';
      if (message.purpose !== purpose || message.pid !== child.pid || !/^[0-9a-f-]{36}$/.test(message.instance)) throw refused();
      if (purpose === 'host_handoff' && message.status === 'not_required' && !instance ||
          message.status === 'confirmed' && instance === message.instance) return {status:message.status};
      const {pid, challenge, deadline} = message;
      const remaining = deadline - Date.now();
      if (message.status !== 'challenge' || instance || !/^[0-9a-f]{64}$/.test(challenge) ||
          !Number.isSafeInteger(deadline) || remaining <= 0 || remaining > 30000) throw refused();
      instance = message.instance;
      let timer;
      try {
        const verified = await Promise.race([
          verifyStopped({pid, instance, challenge, deadline}),
          new Promise(resolve => { timer = setTimeout(() => resolve(false), remaining); }),
        ]);
        if (verified !== true || Date.now() >= deadline || child.exitCode !== null || child.signalCode !== null) throw refused();
      } finally { clearTimeout(timer); }
      pipe.write(JSON.stringify({confirm:challenge}) + '\n');
    }
    throw refused();
  } catch {
    throw refused();
  } finally { pipe.destroy(); }
}
