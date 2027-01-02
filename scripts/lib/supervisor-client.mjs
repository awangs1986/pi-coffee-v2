import {backupPeerFrames} from '../../dist/src/host/backup-peer-client.js';

export const controlSocket='/run/pi-coffee-supervisor/control.sock';

// The service identity is pinned by the installed client. No credentials or
// command arguments are read from a workspace, the environment or a model.
export async function supervisorRequest(socketPath,input,serviceUid=0){
 for await(const result of backupPeerFrames({socket:socketPath,serviceUid,request:input,
  timeoutMs:10000,maxBytes:65536})){
  if(typeof result?.ok!=='boolean')break;
  return result;
 }
 throw Error('supervisor_unavailable');
}

export function supervisorCli(argv,socketPath=controlSocket,serviceUid=0){
 const [action,first,second,confirmation]=argv;
 let input;
 if(['status','releases'].includes(action)&&argv.length===1)input={action};
 if(action==='maintenance-preview'&&argv.length===2)input={action,key:first};
 if(action==='maintenance'&&argv.length===5&&argv[4]==='--confirm')
  input={action,key:first,planSha256:second,operationId:confirmation,confirmed:true};
 if(action==='maintenance'&&argv.length===7&&argv[6]==='--confirm'&&/^\d{1,16}$/.test(argv[5]))
  input={action,key:first,planSha256:second,operationId:confirmation,fingerprint:argv[4],expiresAt:Number(argv[5]),confirmed:true};
 if(action==='maintenance'&&argv.length===8&&argv[6]==='--interrupt'&&argv[7]==='--confirm'&&/^\d{1,16}$/.test(argv[5]))
  input={action,key:first,planSha256:second,operationId:confirmation,fingerprint:argv[4],expiresAt:Number(argv[5]),mode:'force',confirmed:true};
 if(action==='executor-preview'&&argv.length===2)input={action,key:first};
 if(action==='revocation-status'&&argv.length===2)input={action,key:first};
 if(action==='revoke-tools'&&argv.length===5&&argv[4]==='--confirm')
  input={action,key:first,planSha256:second,operationId:confirmation,confirmed:true};
 if(action==='upgrade-executor'&&argv.length===5&&argv[4]==='--confirm')
  input={action,key:first,preview:second,operationId:argv[3],confirmed:true};
 if(['accept-local','force'].includes(action)&&argv.length===3&&second==='--confirm')input={action,operationId:first,confirmed:true};
 if(['result','diagnose'].includes(action)&&argv.length===2)input={action,operationId:first};
 if(action==='restart'&&argv.length===4&&confirmation==='--confirm')
  input={action,scope:first,operationId:second,confirmed:true};
 if(['deploy','rollback','upgrade-web','rollback-web','upgrade-host','rollback-host'].includes(action)&&argv.length===8&&argv[7]==='--confirm'&&/^(0|[1-9][0-9]*)$/.test(second))
  input={action,key:first,generation:Number(second),planSha256:argv[3],version:argv[4],commit:argv[5],
   operationId:argv[6],confirmed:true,plugin:null};
 if(['upgrade-plugin','rollback-plugin'].includes(action)&&argv.length===9&&argv[8]==='--confirm'&&/^(0|[1-9][0-9]*)$/.test(argv[3]))
  input={action,plugin:first,key:second,generation:Number(argv[3]),planSha256:argv[4],version:argv[5],commit:argv[6],
   operationId:argv[7],confirmed:true};
 if(['upgrade-pair','rollback-pair'].includes(action)&&argv.length===9&&argv[8]==='--confirm'&&
    [second,argv[3]].every(n=>/^(0|[1-9][0-9]*)$/.test(n)))
  input={action,key:first,generation:Number(second),webGeneration:Number(argv[3]),planSha256:argv[4],
   version:argv[5],commit:argv[6],operationId:argv[7],confirmed:true,plugin:null};
 if(!input)return {ok:false,error:'usage'};
 return supervisorRequest(socketPath,input,serviceUid);
}
