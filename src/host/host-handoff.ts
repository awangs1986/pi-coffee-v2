import {randomUUID} from 'node:crypto';
import {Socket} from 'node:net';
import {kernelPeerCredentials} from './linux-file-lease.js';
import {sha} from './restore-files.js';

/** A single bounded challenge on an inherited socketpair. No network listener,
 * reusable acceptance file, or control over the operation being performed. */
export function openHostHandoff(instance:string, purpose:'host_handoff'|'personal_source'|'backup_rollback' = 'host_handoff') {
  const expired = () => Error('Private Host handoff refused or expired');
  const timeout = Number(process.env.PI_COFFEE_HANDOFF_TIMEOUT_MS ?? 30000);
  const peer = kernelPeerCredentials(3);
  if (!Number.isSafeInteger(timeout) || timeout < 250 || timeout > 30000 ||
      peer.pid !== process.ppid || peer.pid <= 1 || (peer.uid !== process.getuid?.() && peer.uid !== 0)) throw expired();
  const socket = new Socket({fd:3, readable:true, writable:true});
  const identity = {pid:process.pid, instance, purpose};
  let accepted = false;
  let receive:((data:Buffer)=>void)|undefined;
  socket.on('error', () => socket.destroy());
  socket.on('data', data => { if (receive) receive(data); else socket.destroy(); });
  const assertConnected = () => {
    if (socket.destroyed || socket.readableEnded || peer.pid !== process.ppid) throw expired();
  };
  return {
    async confirm(proof:string) {
      assertConnected();
      if (receive || accepted) throw expired();
      const challenge = sha(JSON.stringify({proof, instance, purpose, nonce:randomUUID()}));
      const deadline = Date.now() + timeout, until = performance.now() + timeout;
      const expected = JSON.stringify({confirm:challenge}) + '\n';
      await new Promise<void>((resolve,reject) => {
        let buffer = '';
        const fail = () => finish(false);
        const timer = setTimeout(fail, timeout);
        const finish = (ok:boolean) => {
          clearTimeout(timer);
          socket.off('close',fail);
          receive = undefined;
          if (ok && performance.now() < until && Date.now() < deadline) resolve();
          else reject(expired());
        };
        socket.once('close',fail);
        receive = data => {
          buffer += data;
          if (!expected.startsWith(buffer)) fail();
          else if (buffer === expected) finish(true);
        };
        socket.write(JSON.stringify({...identity, status:'challenge', challenge, deadline}) + '\n');
      });
      assertConnected();
      accepted = true;
    },
    assertConnected,
    done() {
      assertConnected();
      socket.end(JSON.stringify({...identity, status:accepted ? 'confirmed' : 'not_required'}) + '\n', () => socket.destroy());
    },
    abort() { socket.destroy(); },
  };
}
export type HostHandoff = ReturnType<typeof openHostHandoff>;
