// Optional offline preflight for the evidence index. Provenance comes from
// the trusted verifier, never the executing model or an assertion in a sample.
// Recipients still need to inspect the actual records and sign ACCEPTANCE.csv.
function deliveryMatches({buildId,deviceBytes,hash},delivery){
 if(!Number.isSafeInteger(deviceBytes)||deviceBytes<=0||!/^[a-f0-9]{64}$/.test(buildId)||
    !/^[a-f0-9]{40}$/.test(delivery?.hostCommit))return false;
 const {cold,warm,attempts,reuseAttempts}=delivery;
 const matches=(s,cached)=>s?.state==='connected'&&s.buildId===buildId&&
  ['rpc','cli'].includes(s.transport)&&typeof s.displayStarted==='boolean'&&
  s.deployment?.cached===cached&&s.deployment.deviceHash===hash&&
  s.deployment.bytes===(cached?0:deviceBytes);
 const order=['localSend','scp','stream','chunks'];
 return matches(cold,false)&&matches(warm,true)&&Array.isArray(reuseAttempts)&&reuseAttempts.length===0&&
  Array.isArray(attempts)&&attempts.length>0&&attempts.length<=order.length&&
  attempts.every((entry,i)=>entry?.method===order[i]&&entry.size===deviceBytes&&entry.sha256===hash&&
   (i===attempts.length-1?entry.state==='verified':
    entry.state==='failed'||i<2&&entry.state==='unavailable'));
}

// The trusted Host pairs events per preparation and checks the operation ID
// against the service. The offline index can only check shape and consistency.
export function reviewLocalSend(release,delivery){
 if(!/^[a-f0-9]{64}$/.test(release?.hash)||!deliveryMatches(release,delivery))return false;
 const {attempts,receipts,reuseReceipts}=delivery;
 if(attempts.length!==1||attempts[0]?.method!=='localSend'||!Array.isArray(receipts)||receipts.length!==1||
    !Array.isArray(reuseReceipts)||reuseReceipts.length!==0)return false;
 const [r]=receipts;
 return r?.state==='staged'&&['send','status'].includes(r.via)&&typeof r.operationId==='string'&&
  /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i.test(r.operationId)&&
  r.bytes===release.deviceBytes&&r.sha256===release.hash;
}

export function reviewEvidence(release,record){
 const gaps=[];
 const samples=Array.isArray(record?.samples)?record.samples:[];
 const commit=release?.source?.commit,device=release?.hash,provider=release?.provider?.hash;
 if(!/^[a-f0-9]{40}$/.test(commit)||![device,provider].every(hash=>/^[a-f0-9]{64}$/.test(hash)))
  gaps.push('missing_identity');
 const names=['handshake','single','ambiguous'];
 for(const name of names){
  const rows=samples.filter(s=>s?.name===name);
  const s=rows[0];
  if(rows.length!==1||s.source!=='device'||!s.receiver||!s.path||s.commit!==commit||
    s.deviceHash!==device||s.providerHash!==provider)gaps.push(name);
 }
 if(!Array.isArray(record?.unresolved)||record.unresolved.length)gaps.push('unresolved');
 if(record?.releaseConfirmed!==true)gaps.push('release');
 if(release?.deviceBytes!==undefined&&!deliveryMatches(release,record?.delivery))gaps.push('delivery');
 return {complete:gaps.length===0,gaps,productionApproved:false};
}
