// Private supervisor entry. The Web process writes a closed intent schema;
// only the resident controller can resolve a plan or change live members.
import {isDeepStrictEqual} from 'node:util';
import {intentDigest,publishRollback,readRollback} from '../../dist/src/shared/release-rollback.js';
import {blocker} from './maintenance-drain.mjs';

export async function consumeRollback({directory,operationId,operators,controller,resolve,authorize,inspect,verify}){
 const intent=await readRollback(directory,'intents',operationId);
 if(!intent||!Array.isArray(operators)||!operators.includes(intent.owner)||
    ![resolve,authorize,inspect,verify].every(value=>typeof value==='function'))throw Error('Rollback unavailable');
 const input=Object.freeze(intent.request);
 Object.freeze(intent);
 const base={schemaVersion:1,owner:intent.owner,operationId,intentDigest:intentDigest(intent)};
 const unconfirmed={operationId,state:'unconfirmed'};
 const read=async area=>{
  const value=await readRollback(directory,area,operationId);
  if(value&&(value.owner!==intent.owner||value.intentDigest!==base.intentDigest))throw Error('Wrong rollback owner');
  return value;
 };
 const prior=await read('receipts');
 if(prior)return prior;
 const finish=async(state,actual)=>{
  const receipt={...base,state,...(actual?{generation:actual.generation,commit:actual.commit}:{})};
  if(!await publishRollback(directory,'receipts',operationId,receipt))return await read('receipts');
  return receipt;
 };
 const plugin=input.plugin??undefined;
 // A prior claim is irreversible. An interrupted worker can only observe the
 // original controller operation. It cannot send the rollback again.
 const reconcile=async()=>{
  const result=await controller.result(operationId);
  if(!result||result.status==='pending')return unconfirmed;
  if(result.operationId!==operationId||result.combination!==input.planSha256||result.plugin!==plugin)
   return finish('review');
  if(result.status==='aborted')return finish('cancelled');
  const partial=Boolean(plugin&&result.side==='target'&&result.rolledBackPlugins?.includes(plugin));
  if(result.status!=='active'||result.generation!==input.generation+1||result.commit!==input.commit||
    (!partial&&(result.side!=='active'||result.rolledBackPlugins?.length)))return finish('review');
  const current=async()=>{
   const value=await controller.status();
   return !value.pending&&value.operationId===operationId&&value.generation===result.generation&&
    value.status==='active'&&value.side===result.side&&value.view===result.view&&
    value.combination===result.combination&&value.commit===result.commit&&
    value.sources===result.sources&&value.plugin===result.plugin&&
    isDeepStrictEqual(value.rolledBackPlugins,result.rolledBackPlugins)&&
    value.group===result.group&&value.groupView===result.groupView;
  };
  if(!await current()||await verify(intent,result)!==true||!await current())return finish('review');
  return finish(partial?'partial_rollback':'rolled_back',result);
 };
 if(await read('claims'))return reconcile().catch(()=>unconfirmed);
 if(!await publishRollback(directory,'claims',operationId,base))return unconfirmed;
 let dispatch=false;
 try{
  if(Date.now()>=intent.expiresAt||await controller.result(operationId)||await authorize(intent)!==true)
   return await finish('blocked');
  const plan=await resolve(input.key);
  if(plan?.receipt?.status!=='READY'||plan.receipt.combinationSha256!==input.planSha256)
   return await finish('blocked');
  const request={receipt:plan.receipt,options:plan.options,operationId,expectedGeneration:input.generation,side:'active',plugin};
  const preview=await controller.preview(request);
  if(preview.status!=='eligible'||preview.generation!==input.generation||preview.combination!==input.planSha256||
    preview.version!==input.version||preview.commit!==input.commit||
    (plugin&&(preview.changed.length!==1||preview.changed[0]!==plugin)))return await finish('blocked');
  const before=await inspect(intent);
  const safe=(state,pin)=>state?.backupReady===true&&state.rollbackProtected===true&&!blocker(state,pin);
  if(!safe(before))return await finish('blocked');
  await controller.applyRollback(request,async actual=>{
   const state=await inspect(intent);
   if(!safe(state,before.queues.digest)||actual.commit!==input.commit||actual.version!==input.version||
     await authorize(intent)!==true||Date.now()>=intent.expiresAt)return false;
   dispatch=true;
   return true;
  });
  return await reconcile();
 }catch{
  if(!dispatch)return finish('blocked');
  return unconfirmed;
 }
}
