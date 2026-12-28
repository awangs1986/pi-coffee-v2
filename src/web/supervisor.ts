import {backupPeerFrames} from '../host/backup-peer-client.js';

export interface SupervisorEndpoint {socketPath:string;serviceUid?:number}

/** The authenticated Web gateway supplies actor. This is neither an API
 * for browser-selected operations nor a client with general CLI access. */
export async function supervisorIntent(endpoint:SupervisorEndpoint,actor:string,request:object){
 const envelope={action:'web',actor,request};
 for await(const result of backupPeerFrames({socket:endpoint.socketPath,serviceUid:endpoint.serviceUid??0,
   request:envelope,timeoutMs:9000,maxBytes:65536})){
  if(typeof result?.ok==='boolean')return result;
  break;
 }
 throw Error('supervisor_unavailable');
}
