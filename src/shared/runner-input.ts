import type {IncomingMessage} from 'node:http';
import {readJson} from './http.js';
import {MAX_FRAME_BYTES} from './protocol.js';

export const isWorkConnectionAction=(action:unknown)=>typeof action==='string'&&
  ['temporary','connections','connection_settings','add_connection','change_connection','forget_connection','select_target'].includes(action);

export {remoteInput} from './protocol.js';

/** One WS prompt plus at most eight 4096-character credentials. A JSON
 * escape may require six bytes per character. Keep ordinary runner requests
 * small and never reflect JSON.parse diagnostics containing credentials. */
export async function readRunnerInput(req:IncomingMessage) {
  const input=await readJson(req,MAX_FRAME_BYTES+256*1024).catch(()=>{
    throw Error('invalid_runner_request');
  });
  if(!input||typeof input!=='object'||Array.isArray(input))throw Error('invalid_runner_request');
  if(input.action!=='temporary'&&Buffer.byteLength(JSON.stringify(input))>65536)throw Error('Request too large');
  return input;
}
