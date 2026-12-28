// Private operator entry. A separate Web process owns the listener and
// browser router, never the Host lease, credentials for Agents or task files.
import {randomUUID} from 'node:crypto';
import {WebBusinessController} from '../../dist/src/web/business-controller.js';
import {join} from 'node:path';
import {exists,readJson} from '../../dist/src/host/restore-files.js';
import {previewEvidence,claimReleaseOwner,loadSealed,restoredSelection} from './rolling-owner.mjs';
import {groupIdentity,resolveSplit,splitGroup} from './split-contract.mjs';
import {RollingController,qualifiedViews,remainingBytes,matches} from './rolling-controller.mjs';
import {restoreBrowsers,retainBrowser} from './browser-retention.mjs';
import * as members from './release-members.mjs';
import {localStartup,stageStartup,stagedIdentity} from './resident-startup.mjs';

export {loadSealed};

function validate(scope){
 for(const view of [scope.active,scope.target]){
  const parts=Object.values(view.parts);
  if(view.data!==undefined||parts.filter(p=>p.kind==='browser').length!==1||
   parts.some(p=>!['browser','web-handler'].includes(p.kind))||parts.length>2||
   parts.some(part=>part.dataWriteFormat!==undefined||part.dataReadRange!==undefined))
   throw Error('Unsupported independent Web member');
 }
}

export async function openWebOwner({root,initial,plans,groups,minimumBytes,bootstrap},resolve=(key,group)=>loadSealed(group?groups:plans,key)){
 const lease=await claimReleaseOwner(root);
 const controllers={};
 const ownerEpoch=randomUUID();
 let closed=false;
 const assertHeld=()=>{if(closed)throw Error('Web owner closed');lease.assertHeld();};
 const close=async()=>{
  if(closed)return;
  closed=true;
  try{await controllers.web?.close();}finally{lease.release();}
 };
 async function qualified(key,input){
  const plan=await resolve(key);
  validate(plan.receipt.scope);
  for(const side of ['active','target']){
   const scope=plan.receipt.scope;
   for(const [key,part] of Object.entries(scope[side].parts)){
    if(part.kind==='web-handler'){
     const files=scope.selection[side][key]?.files;
     if(!Array.isArray(files)||files.length!==1||files[0]!=='dist/src/web/business.js')
      throw Error('Unsupported independent Web member');
    }
   }
  }
  return resolveSplit(plan,'web',resolve,input);
 }
 try{
  if(!Number.isSafeInteger(minimumBytes)||minimumBytes<1||await remainingBytes(root)<minimumBytes)
   throw Error('Insufficient space');
  const file=join(root,'active.json'),current=await exists(file)?await readJson(file):undefined;
  const {receipt,options}=bootstrap?await localStartup(root,'web',bootstrap,current):await qualified(initial);
  validate(receipt.scope);
  if(splitGroup(receipt))qualifiedViews(receipt,'target');
  const {side}=restoredSelection(receipt,current);
  const view=receipt.scope[side];
  if(Object.values(view.parts).some(part=>part.kind==='web-handler'))
   controllers.web=new WebBusinessController(['pi','codex']);
  for(const key of Object.keys(view.parts)){
   const member=await members.prepareMember(controllers,receipt,options,key,side,true);
   try{member.assertReady();member.activate();}finally{await member.discard();}
  }
  if(!matches(controllers,members,view,receipt.scope.selection[side]))throw Error('Web baseline mismatch');
  await restoreBrowsers(root,controllers.browser,splitGroup(receipt)?.scope[side]??view);
  await retainBrowser(root,controllers.browser,view);
  if(!bootstrap)await stageStartup(root,'web',receipt,options,current);
  const control=new RollingController({root,controllers,members,minimumBytes,initialGroup:groupIdentity(receipt,side),
   data:{assertHeld,observe:()=>({ownerEpoch})},webOnly:true,
   probe:async()=>Boolean(controllers.browser.current().read('app.js'))&&(!controllers.web||
    (await controllers.web.decide({scope:'identity:0',method:'GET',path:'/api/workspace'})).forward===true)});
  return {
   services:{browser:controllers.browser,web:controllers.web,close},
   async command(input,guard){
    assertHeld();
    if(input.action==='settled-status')return control.lock(async lock=>{
     const status=await this.command({action:'status'});
     lock.assertHeld();
     return status;
    });
    if(input.action==='status')return {current:await control.status(),startup:await stagedIdentity(root,'web',await control.status()),browser:controllers.browser.current().id,
     web:controllers.web?.observe(),webDraining:controllers.web?.draining()};
    if(input.action==='result')return await control.result(input.operationId)??{status:'not_found'};
    if(!['preview','activate','rollback','reconcile'].includes(input.action)||input.plugin!==undefined)
     throw Error('Unsupported Web action');
    let plan;
    try{plan=await qualified(input.plan,input);}
    catch(error){
     if(input.action==='preview'&&error.message==='Unsupported independent Web member')
      return {status:'maintenance',reasons:['stable_identity']};
     throw error;
    }
    const args={...plan,operationId:input.operationId,
     expectedGeneration:input.expectedGeneration,side:input.action==='rollback'?'active':input.action==='activate'?'target':input.side};
    if(input.action==='preview'){
     const {scope}=args.receipt,side=args.side??'target';
     const browser=Object.keys(scope[side].parts).find(key=>scope[side].parts[key].kind==='browser');
     const commit=scope.selection[side][browser].commit;
     const key=Object.keys(scope[side].parts).find(name=>scope[side].parts[name].kind==='web-handler');
     const source=key&&scope.selection[side][key].commit;
     const businessTarget=source?{id:'web',key,commit:source,version:scope.releases[source].version,
      digest:scope[side].parts[key].digest}:undefined;
     return {...await control.preview(args),...previewEvidence(args.receipt),businessTarget,
      browserTarget:{commit,version:scope.releases[commit].version,id:scope[side].parts[browser].digest}};
    }
    if(input.action==='reconcile')return control.reconcile(args);
    return control.apply(args,guard);
   }
  };
 }catch(error){await close();throw error;}
}
