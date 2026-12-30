import {lstat,readFile} from 'node:fs/promises';
import {join} from 'node:path';
import type {SavedKey,TestPlatform} from './work-connections.js';

export async function readAvailability(root:string){
 const file=join(root,'testing-availability.json');
 const info=await lstat(file).catch(error=>{if(error.code!=='ENOENT')throw error;});
 if(!info)return;
 if(!info.isFile()||info.nlink!==1||info.size>2048)throw Error('testing_policy_unknown');
 const status=JSON.parse(await readFile(file,'utf8'));
 if(status.version!==1||!Number.isSafeInteger(status.until)||typeof status.revision!=='string'||
    !['busy','offline'].includes(status.state))throw Error('testing_policy_unknown');
 if(status.until<=Date.now())return;
 // A legacy negative observation may block dispatch. Only private,
 // operator-owned evidence may positively attest to another environment.
 const trusted=(info.mode&0o077)===0&&info.uid===process.getuid?.();
 return {until:status.until as number,state:status.state as 'busy'|'offline',revision:status.revision as string,
  evidence:trusted?status.equivalence:undefined};
}

export type EquivalentRequest={
 from:'testing'|SavedKey;to:SavedKey;originalRevision:string;targetRevision:string;
 platform:TestPlatform;projectIdentity:string;job:string;
};
export type EquivalentTest=EquivalentRequest&{
 version:string;commit:string;inputsDigest:string;proof:string;
};
const hash=(s:unknown)=>typeof s==='string'&&/^[0-9a-f]{64}$/.test(s);
export async function equivalentEvidence(root:string,request:EquivalentRequest){
 const status=await readAvailability(root);
 if(status?.state!=='busy'||status.revision!==request.originalRevision)return;
 const pair=status.evidence;
 if(!pair||pair.job!==request.job||pair.projectIdentity!==request.projectIdentity||pair.target!==request.to||
    pair.targetRevision!==request.targetRevision)return;
 const a=pair.original,b=pair.replacement;
 if(!a||!b||a.platform!==request.platform||a.platform!==b.platform||
    typeof a.commit!=='string'||!/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(a.commit)||a.commit!==b.commit||
    !['tools','dependencies','inputsDigest'].every(key=>hash(a[key])&&a[key]===b[key]))return;
 return {commit:a.commit as string,inputsDigest:a.inputsDigest as string,
  proof:JSON.stringify([status.until,a.commit,a.inputsDigest,a.tools,a.dependencies])};
}
