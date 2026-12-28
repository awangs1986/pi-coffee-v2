import {isDeepStrictEqual} from 'node:util';
import {intentDigest,publishRollback,readRollback,rollbackId,rollbackOwner,rollbackRequest,
  type RollbackIntent} from '../shared/release-rollback.js';
import type {readReleaseCenter} from './release-center.js';

export interface RollbackOptions {directory:string; operators:readonly string[]}
export class RollbackError extends Error {constructor(readonly status:number){super('Rollback unavailable');}}
export function rollbackOptions(env=process.env):RollbackOptions|undefined{
  const directory=env.PI_COFFEE_ROLLBACK_DIR;
  const operators=env.PI_COFFEE_ROLLBACK_OPERATORS?.split(',').map(s=>s.trim());
  if(directory&&operators?.length&&operators.every(rollbackOwner))return {directory,operators};
}

export class Rollbacks {
  private readonly admissions=new Map<string,Promise<unknown>>();
  constructor(private config:RollbackOptions){}
  allows(owner:string){return this.config.operators.includes(owner);}
  async status(owner:string,id:unknown){
    if(!rollbackId(id))throw new RollbackError(400);
    const root=this.config.directory;
    const intent:RollbackIntent|undefined=await readRollback(root,'intents',id);
    if(!intent||intent.owner!==owner)throw new RollbackError(404);
    const receipt=await readRollback(root,'receipts',id);
    if(!receipt){
      const claimed=await readRollback(root,'claims',id);
      if(claimed&&(claimed.owner!==owner||claimed.intentDigest!==intentDigest(intent)))throw new RollbackError(503);
      return {operationId:id,state:claimed?'unconfirmed':'submitted'};
    }
    const states=['blocked','review','rolled_back','partial_rollback','cancelled'];
    if(receipt.owner!==owner||receipt.intentDigest!==intentDigest(intent)||!states.includes(receipt.state))
      throw new RollbackError(503);
    const verified=receipt.state==='rolled_back'||receipt.state==='partial_rollback';
    if(verified&&(receipt.generation!==intent.request.generation+1||receipt.commit!==intent.request.commit||
        receipt.state==='partial_rollback'&&!intent.request.plugin))throw new RollbackError(503);
    return {operationId:id,state:receipt.state,...(verified?{commit:receipt.commit,generation:receipt.generation}:{})};
  }

  async submit(owner:string,input:unknown,observe:()=>ReturnType<typeof readReleaseCenter>,authorized:()=>Promise<boolean>){
    if(!this.allows(owner))throw new RollbackError(403);
    if(!rollbackRequest(input))throw new RollbackError(400);
    const root=this.config.directory,id=input.operationId;
    const admit=async()=>{
      const check=async()=>{
        const prior=await readRollback(root,'intents',id);
        if(prior&&(prior.owner!==owner||!isDeepStrictEqual(prior.request,input)))throw new RollbackError(409);
        return prior;
      };
      if(!await check()){
        const report=await observe();
        if(!report.aligned||report.generation!==input.generation||report.source!=='current'||
           !report.observedAt||report.observedAt+300000<=Date.now()||
           !report.rollbacks.some(row=>row.eligible&&row.key===input.key&&(row.plugin??null)===input.plugin&&
             row.planSha256===input.planSha256&&row.commit===input.commit&&row.version===input.version))
          throw new RollbackError(409);
        if(!await authorized())throw new RollbackError(403);
        const intent:RollbackIntent={schemaVersion:1,owner,expiresAt:report.observedAt+300000,request:input};
        if(!await publishRollback(root,'intents',id,intent)&&!await check())throw new RollbackError(503);
      }
      return this.status(owner,id);
    };
    const prior=this.admissions.get(id)??Promise.resolve();
    const current=prior.catch(()=>undefined).then(admit);
    this.admissions.set(id,current);
    try{return await current;}finally{if(this.admissions.get(id)===current)this.admissions.delete(id);}
  }
}
