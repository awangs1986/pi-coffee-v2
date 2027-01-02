// Pass this synthetic administrator explicitly to the isolated Host process.
export const backupActor='fixtureadmin';
export function requireBackupIdentity({policy,owner,enrollment,client,request}:{
 policy:{administrator:string;actors:Record<string,{role:string}>};
 owner:{administrator:string}; enrollment:{actor:string}; client:{actor:string}; request:string;
}){
 for(const [name,actor] of Object.entries({policy:policy.administrator,owner:owner.administrator,
  enrollment:enrollment.actor,client:client.actor,request})){
  if(actor!==backupActor)throw Error('Invalid synthetic backup fixture administrator in '+name);
 }
 if(policy.actors[backupActor]?.role!=='administrator')throw Error('Missing backup fixture administrator role');
}

type BackupStatus={status:number;body:{error?:string;canManage?:boolean}};
export async function requireBackupAccess(post:(path:string,body:unknown,actor:string)=>Promise<BackupStatus>,scope:string){
 const action={action:'status',scope};
 const admin=await post('/api/backup',action,backupActor);
 const reader=await post('/api/backup',action,'fixture-reader');
 if(admin.status!==200||admin.body.canManage!==true||reader.status!==403||
    reader.body.error!=='Backup administration requires '+backupActor){
  throw Error('Host backup authorization failed: administrator HTTP '+admin.status+', reader HTTP '+reader.status);
 }
 return {administrator:admin.status,reader:reader.status};
}
