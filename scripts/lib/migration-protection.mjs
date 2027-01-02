// Evidence is read by the private site controller, not provided by the
// operator's request. Recovery material and actual data remain untouched.
const digest=value=>typeof value==='string'&&/^[0-9a-f]{64}$/.test(value);
const format=n=>Number.isSafeInteger(n)&&n>=1;
const accepts=(reader,n)=>format(n)&&Array.isArray(reader?.read)&&reader.read.length===2&&
 reader.read.every(format)&&reader.read[0]<=n&&reader.read[1]>=n;

export function migrationPreview(data){
 if(data===undefined)return {state:'neutral'};
 const readers=[data?.from,data?.to,data?.rollback];
 if(readers.some(r=>!format(r?.write)||!accepts(r,r.write)))return {state:'blocked',reason:'invalid_format'};
 if(readers.some(r=>readers.some(w=>!accepts(r,w.write))))
  return {state:'separate_migration',reason:'incompatible_reader',recoveryRequired:true};
 return {state:data.from.write===data.to.write?'compatible':'protected_change',
  recoveryRequired:data.from.write!==data.to.write};
}

export async function recoveryGuard(data,op,read){
 const decision=migrationPreview(data);
 if(decision.reason)throw Error('backup');
 if(!decision.recoveryRequired)return async()=>{};
 let pin;
 const check=async()=>{
  if(typeof read!=='function')throw Error('backup');
  const proof=await read(op);
  if(!proof||proof.before!==op.before||proof.target!==op.target||proof.passed!==true||
    proof.format!==data.from.write||proof.operationId!==op.operationId||!digest(proof.planSha256)||
    !Number.isSafeInteger(proof.expiresAt)||proof.expiresAt<=Date.now()||
    proof.protected!==true||!digest(proof.checkpoint)||!digest(proof.exercise)||
    ![data.from,data.to,data.rollback].every(r=>accepts(r,proof.format)))throw Error('backup');
  const binding=JSON.stringify([proof.planSha256,proof.format,proof.expiresAt,proof.checkpoint,proof.exercise]);
  if(pin!==undefined&&pin!==binding)throw Error('backup');
  pin=binding;
 };
 await check();
 return check;
}
