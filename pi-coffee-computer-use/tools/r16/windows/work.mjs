import {createHash,randomUUID} from 'node:crypto';
import {readdir,lstat,mkdir,open,readFile,unlink,writeFile} from 'node:fs/promises';
import {isAbsolute,join} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';

const hash=value=>createHash('sha256').update(JSON.stringify(value)).digest('hex');
const validId=id=>typeof id==='string'&&id.trim()!==''&&id.length<=256;
const refuse=reason=>({status:'refused',dispatch:'not_sent',reason,canReplay:false});
const unknown=()=>({status:'effect_unknown',dispatch:'unknown',reason:'receipt_unavailable',canReplay:false});
const processKey=t=>hash([t.pid,t.birth]);
const windowKey=t=>hash([t.pid,t.birth,t.window_id]);
// Never match captions by prefix. The selected tab is sampled after saving
// because the application may remove an unsaved marker from its caption.
const documentKey=t=>t?.document?hash([t.index,t.document]):undefined;
const lf=s=>s.replaceAll('\r\n','\n');
const append=(file,value)=>writeFile(file,JSON.stringify(value),{flag:'wx',flush:true,mode:0o600});
const read=file=>readFile(file,'utf8').then(JSON.parse,e=>{if(e.code!=='ENOENT')throw e});
const unchanged=(a,b)=>['dev','ino','size','mtimeNs','ctimeNs'].every(k=>a[k]===b[k]);

// R12 text compatibility, sampled locally from a fresh file handle. No path,
// native identifiers, user text or images are written to the operation log.
async function sample(path){
 let file,first;
 try{
  first=await lstat(path,{bigint:true});
  if(!first.isFile())throw Error('invalid_document');
  file=await open(path,'r');
  if(!unchanged(first,await file.stat({bigint:true})))throw Error('document_changed');
  const digest=createHash('sha256'),chunk=Buffer.allocUnsafe(128*1024);
  let bytes=0;
  for(;;){
   const {bytesRead}=await file.read(chunk,0,chunk.length,null);
   if(!bytesRead)break;
   bytes+=bytesRead;
   if(bytes>first.size)throw Error('document_changed');
   digest.update(chunk.subarray(0,bytesRead));
  }
  if(BigInt(bytes)!==first.size||!unchanged(first,await file.stat({bigint:true}))||
     !unchanged(first,await lstat(path,{bigint:true})))throw Error('document_changed');
  return {sha256:digest.digest('hex'),bytes};
 }catch(e){
  if(!first&&e.code==='ENOENT')return null;
  throw e;
 }finally{await file?.close()}
}

const pathKey=path=>hash(process.platform==='win32'?path.toLowerCase():path);
const filePath=s=>typeof s==='string'&&isAbsolute(s)&&!s.includes('\0');
const boundSpec=s=>hash([pathKey(s.path),s.sha256,s.expectedText]);
const confirmed=r=>r?.dispatch==='not_sent'&&r.status==='refused'||r?.dispatch==='sent'&&r.status==='verified';
const safeResult=({id,status,dispatch,effect,reason,executor,route,source,phase,fallbackReason,progress,fileEvidence})=>
 ({id,status,dispatch,effect,reason,executor,route,source,phase,fallbackReason,progress,fileEvidence});
const same=(a,b)=>a&&b&&windowKey(a)===windowKey(b);
const stamp=({pid,birth})=>Number.isSafeInteger(pid)&&pid>0&&typeof birth==='string'&&birth.length>0;
const saveChord=step=>step?.op==='keys'?step.keys?.[0]:step?.op==='key'?step.key:undefined;
const isConfirm=step=>/^enter$/i.test(saveChord(step)??'')||['invoke','click'].includes(step?.op);

function encodingOf(text,digest){
 const normalized=lf(text);
 for(const value of new Set([normalized,normalized.replaceAll('\n','\r\n')])){
  const utf16=Buffer.from('\ufeff'+value,'utf16le');
  for(const [encoding,bytes] of [['utf8',Buffer.from(value)],['utf8-bom',Buffer.from('\ufeff'+value)],
   ['utf16le-bom',utf16],['utf16be-bom',Buffer.from(utf16).swap16()]]){
   if(createHash('sha256').update(bytes).digest('hex')===digest)return encoding;
  }
 }
}

// A path-only task can establish a change. It cannot claim content correctness
// until a fresh application readback matches the bytes on disk.
async function verifyDisk(spec,before){
 let disk;
 for(const wait of [0,120,300,600]){
  if(wait)await delay(wait);
  disk=await sample(spec.path).catch(()=>null);
  if(!disk||disk.sha256===before||spec.sha256&&disk.sha256!==spec.sha256)continue;
  if(spec.expectedText===undefined)return {...disk,state:spec.sha256?'disk_verified':'file_changed'};
  const encoding=encodingOf(spec.expectedText,disk.sha256);
  if(encoding)return {...disk,state:'disk_verified',encoding};
 }
}

export async function createWork({root,binding,desktop,current,saveTarget,openDocument,mode}){
 const {scope,task,generation,target}=binding;
 if(!scope||!task||generation==null||!target?.revision||!target.purpose||
    !['control','background','view'].includes(mode))throw Error('invalid_binding');
 const device=join(root,'windows-intents',hash([scope,target.purpose,target.revision]));
 const dir=join(device,hash([task,generation]));
 await mkdir(dir,{recursive:true,mode:0o700});
 const operation=id=>join(dir,hash(['operation',id]));
 const pending=join(device,'pending');
 const marker=({subject,document})=>join(dir,hash([subject,document])+'.last');
 const memory=new Map();
 let seen,busy=false,dialog;
 const valid=async()=>{try{return await current()===true}catch{return false}};
 async function document(id,fallback){
  const spec=await saveTarget?.(id)??fallback??memory.get(id);
  if(!filePath(spec?.path)||spec.expectedText!==undefined&&typeof spec.expectedText!=='string'||
     spec.sha256!==undefined&&!/^[0-9a-f]{64}$/i.test(spec.sha256))return;
  return {path:spec.path,expectedText:spec.expectedText,sha256:spec.sha256?.toLowerCase()};
 }
 async function inspect(args){
  if(busy)return refuse('busy');
  busy=true;
  seen=undefined;
  try{
   if(!await valid())return refuse('binding_changed');
   const {_target,...reply}=await desktop.inspect(args);
   if(!await valid())return refuse('binding_changed');
   if(reply.status==='observed'&&_target&&
    (stamp(_target)&&_target.window_id||_target.launchRef&&reply.launchRef===_target.launchRef))
    seen=structuredClone({access:reply.access,view:reply.view,windowId:reply.windowId,controls:reply.controls??[],target:_target});
   return reply;
  }finally{busy=false}
 }
 async function receipt(id){
  if(!validId(id)||!await valid())return refuse('invalid_receipt');
  const key=operation(id);
  const stored=(await read(key+'.settled'))?.result??await read(key+'.result');
  if(!stored)return unknown();
  if(stored.progress==='waiting_reopen'&&await read(key+'.verified'))stored.progress='reopened';
  return {...stored,operationId:id,canReplay:false};
 }

 async function release(key){
  if(await read(pending)===hash(key))await unlink(pending);
 }
 async function exclusive(key,dispatch){
  // All live writers hold the same legacy OS lease. Look for earlier
  // unresolved dispatches without exposing another project's operation or data.
  // This also handles pre-R16 records after purpose/revision migration.
  const siblings=await readdir(join(root,'windows-intents'),{withFileTypes:true});
  for(const entry of siblings){
   if(!/^[a-f0-9]{64}$/.test(entry.name))continue;
   if(!entry.isDirectory())return refuse('receipt_unavailable');
   const file=join(root,'windows-intents',entry.name,'pending');
   if(file!==pending&&await read(file)!==undefined)return refuse('pending_receipt');
  }
  try{await append(pending,hash(key))}
  catch(e){return e.code==='EEXIST'?refuse('pending_receipt'):refuse('receipt_unavailable')}
  try{
   const result=await dispatch();
   if(confirmed(result)||result.dispatch==='sent'&&result.status==='delivered')await release(key);
   return result;
  }catch{return unknown()}
 }
 async function recordSave(id,proof){
  const key=operation(id);
  if(!await read(key+'.save'))await append(key+'.save',proof);
  await writeFile(marker(proof),JSON.stringify(hash(['operation',id])),{flush:true,mode:0o600});
 }
 async function recordClose(t,effect){
  const proof={subject:windowKey(t),document:documentKey(t)};
  if(!proof.document&&effect==='document_closed')return;
  const file=marker(proof),last=await read(file);
  if(!/^[a-f0-9]{64}$/.test(last??''))return;
  const key=join(dir,last);
  const save=await read(key+'.save');
  if(save?.subject!==proof.subject||save.document!==proof.document)return;
  await append(key+'.closed',proof.subject);
  await unlink(file);
 }
 function witnessed(file,raw){
  const result={...raw,status:'verified',dispatch:'sent',effect:file.state,
   progress:'waiting_reopen',fileEvidence:file};
  delete result.reason;
  return result;
 }

 // Reconciliation never calls desktop.run. A durable intent identifies the
 // original task and target. A disk witness additionally requires a pre-bound
 // expected hash/text, not an arbitrary path provided after the interruption.
 async function reconcile(id,{kind='run',ack}={}){
  if(busy)return refuse('busy');
  if(!validId(id)||!['run','reopen'].includes(kind)||mode==='view')return refuse('invalid_receipt');
  busy=true;
  try{
   if(!await valid())return refuse('binding_changed');
   const key=operation(id)+(kind==='reopen'?'.reopen':'');
   const settled=await read(key+'.settled');
   const reply=(p,done)=>({...p.result,operationId:id,canReplay:false,token:p.token,settled:done});
   if(settled){
    if(ack!==undefined&&ack!==settled.token)return refuse('receipt_conflict');
    if(ack!==undefined)await release(key);
    return reply(settled,await read(pending)!==hash(key));
   }
   const fence=await read(pending);
   if(fence!==undefined&&fence!==hash(key))return refuse('pending_receipt');
   if(!await read(key+'.intent'))return unknown();
   let prepared=await read(key+'.prepared');
   if(!prepared){
    if(ack!==undefined)return refuse('receipt_conflict');
    let result=await read(key+'.result'),proof;
    // A direct action may have a durable driver readback even if the worker
    // stopped before writing the public receipt. Save operations must still
    // pass their independent file check.
    if(!result&&kind==='run'&&!await read(key+'.witness'))result=await read(key+'.driver');
    if(!confirmed(result)){
     if(fence!==hash(key)||kind!=='run')return unknown();
     const witness=await read(key+'.witness');
     const spec=await document(id);
     if(!witness||!spec||boundSpec(spec)!==witness.spec||
        !spec.sha256&&spec.expectedText===undefined)return unknown();
     const file=await verifyDisk(spec,witness.before);
     if(!file||!await valid())return unknown();
     const original=await read(key+'.driver');
     if(original?.dispatch==='not_sent'||original?.effect==='dialog_requested')return unknown();
     proof={...witness.proof,sha256:file.sha256};
     result=witnessed(file,original??{});
    }
    if(!await valid())return unknown();
    prepared={token:randomUUID(),result,proof};
    await append(key+'.prepared',prepared);
   }
   if(ack===undefined)return reply(prepared,false);
   if(ack!==prepared.token||!await valid())return refuse('receipt_conflict');
   if(prepared.proof){
    const spec=await document(id);
    if(!spec||pathKey(spec.path)!==prepared.proof.path||
       (await sample(spec.path))?.sha256!==prepared.proof.sha256)return unknown();
    await recordSave(id,prepared.proof);
   }
   if(!await valid())return unknown();
   await append(key+'.settled',prepared);
   await release(key);
   return reply(prepared,true);
  }catch{return unknown()}
  finally{busy=false}
 }

 async function run({operationId:id,base,steps}){
  if(busy)return refuse('busy');
  if(!validId(id))return refuse('invalid_operation_id');
  if(mode==='view')return refuse('view_only');
  busy=true;
  try{
   if(!await valid())return refuse('binding_changed');
   const key=operation(id),args=structuredClone({base,steps}),digest=hash(args);
   const prior=await read(key+'.intent');
   if(prior)return prior!==digest?refuse('operation_conflict'):receipt(id);
   const obs=seen;
   if(!obs||obs.access!=='control'||obs.view!==base)return refuse('inspect_first');
   const t=obs.target,first=args.steps?.[0];
   if(t.launchRef&&(mode!=='control'||args.steps?.length!==1||first?.op!=='launch'||first.ref!==t.launchRef))
    return refuse('invalid_launch');
   if(!t.launchRef&&first?.op==='launch')return refuse('invalid_launch');
   const chord=saveChord(first)??'',save=/^ctrl\+s$/i.test(chord),saveAs=/^ctrl\+shift\+s$/i.test(chord);
   const owned=dialog&&obs.windowId===dialog.windowId&&same(t.parent,dialog.parent);
   const confirming=owned&&isConfirm(first);
   const subject=confirming?dialog.target:t;
   const fallback=confirming?dialog.spec:save&&filePath(t.path)?{path:t.path}:undefined;
   const spec=save||saveAs||confirming?await document(id,fallback):undefined;
   const possibleDialog=!t.owner&&['invoke','click'].includes(first?.op);
   const dialogSpec=possibleDialog?await document(id):undefined;
   if(save&&!spec||confirming&&!spec)return refuse('file_target_required');
   if(save&&filePath(t.path)&&pathKey(t.path)!==pathKey(spec.path))return refuse('document_changed');
   if(confirming&&dialog.spec&&boundSpec(dialog.spec)!==boundSpec(spec))return refuse('document_changed');
   if(dialog&&t.owner&&isConfirm(first)&&!confirming)return refuse('modal_owner_unverified');
   return await exclusive(key,async()=>{
    let witness;
    if(spec){
     let before;
     try{before=await sample(spec.path)}catch{return refuse('file_unavailable')}
     witness={before:before?.sha256,spec:boundSpec(spec),proof:{subject:windowKey(subject),
      process:processKey(subject),path:pathKey(spec.path),document:documentKey(subject)}};
     await append(key+'.witness',witness);
     memory.set(id,spec);
    }
    if(!await valid())return refuse('binding_changed');
    await append(key+'.intent',digest);
    seen=undefined;
    const raw=await desktop.run(args);
    const {status,dispatch,effect}=raw;
    await append(key+'.driver',safeResult(raw));
    if(!await valid())return unknown();
    let result={...raw,operationId:id,canReplay:false};
    if(dispatch==='sent'&&effect==='dialog_requested'&&raw.dialogWindowId&&(saveAs||save||confirming||dialogSpec)){
     dialog={target:subject,parent:t,windowId:raw.dialogWindowId,spec:spec??dialogSpec};
     result.progress='save_dialog';
    }else if(owned&&!confirming&&status==='verified'&&effect==='dialog_closed'){
     dialog=undefined;
    }else if(spec&&dispatch==='sent'&&['verified','delivered','effect_unknown'].includes(status)){
     const file=await verifyDisk(spec,witness.before);
     if(file&&await valid()){
      const proof={...witness.proof,sha256:file.sha256};
      if(subject.document&&desktop.savedSelection){
       const selected=await desktop.savedSelection(subject).catch(()=>null);
       if(selected)proof.document=documentKey(selected);
      }
      await recordSave(id,proof);
      result=witnessed(file,result);
      dialog=undefined;
     }else if(confirming&&status==='verified'&&effect==='dialog_closed'&&
       (await sample(spec.path))?.sha256===witness.before){
      dialog=undefined;
      result.progress='no_file_change';
     }else result={...result,status:'effect_unknown',reason:'save_unconfirmed',progress:'verify_only'};
    }
    if(dispatch==='sent'&&status==='verified'&&['window_closed','document_closed'].includes(effect))
     await recordClose(t,effect);
    await append(key+'.result',safeResult(result));
    return result;
   });
  }catch{return refuse('receipt_unavailable')}
  finally{busy=false}
 }
 async function saved(id){
  const key=operation(id),proof=await read(key+'.save');
  if(!proof||await read(key+'.closed')!==proof.subject||(await receipt(id)).progress!=='waiting_reopen')return;
  const spec=await document(id);
  if(!spec||pathKey(spec.path)!==proof.path||(await verifyDisk(spec))?.sha256!==proof.sha256)return;
  return {spec,proof};
 }
 async function reopen(id){
  if(mode!=='control'||!openDocument||!validId(id))return refuse('reopen_unavailable');
  if(busy)return refuse('busy');
  busy=true;
  try{
   const key=operation(id),action=key+'.reopen';
   if(await read(key+'.launch'))return refuse('already_requested');
   const verified=await saved(id);
   if(!verified||!await valid())return refuse('reopen_unavailable');
   return await exclusive(action,async()=>{
    const {spec,proof}=verified;
    if(!await valid())return refuse('binding_changed');
    await append(key+'.launch',true);
    await append(action+'.intent',proof.path);
    seen=undefined;
    let instance;
    try{instance=await openDocument(spec.path)}
    catch(e){
     if(!e.notSent)throw e;
     const result=refuse('launch_unavailable');
     await append(action+'.result',result);
     return result;
    }
    if(!instance||!stamp(instance)||!await valid())return unknown();
    const transfer=instance.transition===true&&instance.window_id&&filePath(instance.path)&&pathKey(instance.path)===proof.path;
    if(instance.path!==undefined&&(!filePath(instance.path)||pathKey(instance.path)!==proof.path)||
       processKey(instance)===proof.process&&(!transfer||proof.document&&!instance.document))return unknown();
    await append(key+'.opened',{process:processKey(instance),subject:transfer?windowKey(instance):undefined,
     document:transfer?documentKey(instance):undefined});
    const result={status:transfer?'verified':'delivered',dispatch:'sent',effect:transfer?'document_opened':'launch_requested',
     operationId:id,canReplay:false};
    await append(action+'.result',safeResult(result));
    return result;
   });
  }catch{return unknown()}
  finally{busy=false}
 }
 async function verifyReopenedText(id,{ref}={}){
  if(busy||!seen||!ref||!validId(id))return false;
  busy=true;
  try{
   const key=operation(id),opened=await read(key+'.opened'),t=seen.target;
   if(!opened||opened.process!==processKey(t))return false;
   const verified=await saved(id);
   if(!verified||t.path!==undefined&&(!filePath(t.path)||pathKey(t.path)!==verified.proof.path))return false;
   if(opened.subject&&(opened.subject!==windowKey(t)||opened.document!==documentKey(t)))return false;
   if(windowKey(t)===verified.proof.subject&&(!opened.subject||!opened.document))return false;
   const matches=seen.controls.filter(c=>c.id===ref);
   if(matches.length!==1||matches[0].valueTruncated!==false||typeof matches[0].value!=='string')return false;
   const text=matches[0].value;
   if(verified.spec.expectedText!==undefined&&lf(text)!==lf(verified.spec.expectedText)||
      !encodingOf(text,verified.proof.sha256)||!await valid())return false;
   if(!await read(key+'.verified'))await append(key+'.verified',true);
   return true;
  }catch{return false}
  finally{busy=false}
 }
 return {inspect,run,receipt,reopen,verifyReopenedText,reconcile};
}
