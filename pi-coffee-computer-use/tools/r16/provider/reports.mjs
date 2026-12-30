import {createHash,randomUUID} from 'node:crypto';
import {mkdir,readFile,rename,rm,writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {createRequire} from 'node:module';

const {version}=createRequire(import.meta.url)('../package.json');
const digest=value=>createHash('sha256').update(JSON.stringify(value)).digest('hex');
// Reject sensitive prose as a whole so redacting only part of a quoted path or
// multiword command cannot leave an identifying suffix.
const secret=/(?:password|passphrase|api[_ -]?key|secret|credential|cookie|authorization|bearer|token|private key|\bsk-|\bgh[pousr]_|密码|口令|密钥|凭据|令牌|验证码|原文|用户输入)/i;
const privateData=/[\\/\x00-\x1f\x7f@]|[a-z]:|[a-z0-9+=_-]{36,}|\b(?:\d{1,3}\.){3}\d{1,3}\b/i;
const command=/[;|`<>]|(?:^|\s)(?:powershell|pwsh|cmd|bash|sh|ssh|curl|node|npm|python[3]?|start-process|invoke-\w+|get-\w+|[^\s]+\.exe)(?:\s|$)/i;
function clean(value){
  if(value.length>4096)return '[redacted]';
  const safe=value.normalize('NFKC').trim();
  if(secret.test(safe)||privateData.test(safe)||command.test(safe))return '[redacted]';
  return safe.slice(0,512);
}
const token=value=>typeof value==='string'&&(!secret.test(value)||value==='desktop_authorization_unavailable')&&/^[a-z][a-z0-9_.-]{0,63}$/.test(value)?value:undefined;
function filename(root,binding){
  if(![binding?.scope,binding?.task].every(v=>typeof v==='string'&&v.trim()))
    throw Error('invalid_report_binding');
  return join(root,digest([binding.scope,binding.task])+'.json');
}

async function load(file){
  try{return JSON.parse(await readFile(file,'utf8'));}
  catch(error){if(error.code==='ENOENT')return [];throw error;}
}

function classify({status,code}){
  if(status==='ok')return 'call';
  if(status==='stopped'||['user_stopped','desktop_stopped','cancelled'].includes(code))return 'stop';
  if(['desktop_not_authorized','desktop_authorization_unavailable','view_only','background_only',
    'device_view_only','permission_denied'].includes(code))return 'permission';
  return 'failure';
}

const validId=id=>typeof id==='string'&&id.trim()&&id.length<=256;
const publicId=id=>typeof id==='string'&&/^[a-z0-9][a-z0-9._-]{0,79}$/i.test(id)&&!secret.test(id)
  ?id:validId(id)?digest(id):undefined;
const fields=['expected','actual','cause','evidence','outcome'];
function annotation(input){
  if(!input||typeof input!=='object'||Array.isArray(input)||
     Object.keys(input).some(k=>![...fields,'eventId','operationId','confidence','resolutionOperationId'].includes(k)))
    throw Error('invalid_report');
  if([input.eventId,input.operationId].filter(v=>v!==undefined).length!==1||
    !validId(input.eventId??input.operationId))throw Error('invalid_report');
  const note={};
  for(const name of fields){
    const value=input[name];
    if(value===undefined)continue;
    if(typeof value!=='string'||!value.trim())throw Error('invalid_report');
    note[name]=clean(value);
  }
  if(!Object.keys(note).length)throw Error('invalid_report');
  note.confidence=input.confidence??(note.cause?'suspected':'unknown');
  if(!['suspected','verified','unknown'].includes(note.confidence))throw Error('invalid_report');
  if(input.resolutionOperationId!==undefined){
    if(!validId(input.resolutionOperationId))throw Error('invalid_report');
    note.resolutionOperationId=publicId(input.resolutionOperationId);
  }
  return note;
}

// Rotate successes awaiting potential business reports independently of
// failures. Neither log rotation nor annotations ever touch dispatch receipts.
function recent(rows){
  let calls=0,events=0;
  return rows.reverse().filter(row=>row.kind==='call'?++calls<=32:++events<=64).reverse();
}

// A Host owns the state root. Serialize updates across sessions in that Host.
const writers=new Map();
export function createReports(root){
  const dir=join(root,'reports');
  async function edit(binding,apply){
    const file=filename(dir,binding);
    const work=(writers.get(file)??Promise.resolve()).then(()=>save(file,apply));
    const tail=work.then(()=>{},()=>{});
    writers.set(file,tail);
    try{return await work;}finally{if(writers.get(file)===tail)writers.delete(file);}
  }
  async function save(file,apply){
    await mkdir(dir,{recursive:true,mode:0o700});
    const rows=await load(file);
    const result=apply(rows);
    const temp=file+'.'+randomUUID();
    try{
      await writeFile(temp,JSON.stringify(recent(rows)),{flag:'wx',mode:0o600,flush:true});
      await rename(temp,file);
    }finally{await rm(temp,{force:true});}
    return result;
  }
  return {
    async record(binding,req,reply){
      const key=validId(req.operationId)?digest(req.operationId):undefined;
      const success=reply.status==='ok';
      const inspection=req.name==='desktop.inspect';
      if(success&&!key&&!inspection)return;
      const eventId=randomUUID();
      const system={operationId:publicId(req.operationId),deviceOperationId:publicId(reply.result?.id),
        at:new Date().toISOString(),version,tool:token(req.name)??'unknown',
        status:token(reply.status)??'error',phase:token(reply.phase??reply.result?.phase),
        code:token(reply.reason??reply.result?.reason)??(success?undefined:'unknown'),
        dispatch:token(reply.result?.dispatch)};
      return edit(binding,rows=>{
        const previous=key&&rows.find(r=>r.key===key);
        if(previous)return previous.kind==='call'?undefined:{eventId:previous.eventId};
        rows.push({eventId,key,kind:classify(system),system,notes:[]});
        if(!success||inspection)return {eventId};
      });
    },
    async report(binding,input){
      const note=annotation(input);
      const eventId=input.eventId,key=input.operationId&&digest(input.operationId);
      const resolution=input.resolutionOperationId&&digest(input.resolutionOperationId);
      return edit(binding,rows=>{
        const row=eventId?rows.find(r=>r.eventId===eventId):
          rows.find(r=>r.key===key);
        if(resolution&&!rows.some(r=>r!==row&&r.key===resolution))throw Error('report_not_found');
        if(!row)throw Error('report_not_found');
        if(row.kind==='call')row.kind='business';
        if(!row.notes.some(({at,...previous})=>digest(previous)===digest(note))){
          row.notes.push({at:new Date().toISOString(),...note});
          if(row.notes.length>16)row.notes.splice(1,1);
          rows.splice(rows.indexOf(row),1);
          rows.push(row);
        }
        return {eventId:row.eventId};
      });
    },
    async list(binding,{eventId,operationId,code}={}){
      const op=validId(operationId)?digest(operationId):null;
      const rows=await load(filename(dir,binding));
      return rows.filter(r=>r.kind!=='call'&&
        (eventId===undefined||r.eventId===eventId)&&
        (operationId===undefined||r.key===op)&&
        (code===undefined||r.system.code===code)
      ).map(({key,...event})=>event);
    }
  };
}
