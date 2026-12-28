import {spawn,execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {isDeepStrictEqual} from 'node:util';
import {requireMatch,validateRemote} from './release-candidate.mjs';
const exec=promisify(execFile);

export function requirements(branch,combined,commit){
 requireMatch(branch?.commit?.id===commit&&combined?.sha===commit
   &&typeof branch.enable_status_check==='boolean','remote_identity');
 if(!branch.enable_status_check)return [];
 const required=branch.status_check_contexts;
 requireMatch(Array.isArray(required)&&required.length>0&&combined.state==='success'
   &&required.every(context=>typeof context==='string'&&context.length
    &&combined.statuses?.some(row=>row.context===context&&row.status==='success')),'required_ci');
 return [...required].sort();
}
function credential(repo,url,env){
 return new Promise((resolve,reject)=>{
  const child=spawn('git',['credential','fill'],{cwd:repo,env,timeout:12000,stdio:['pipe','pipe','ignore']});
  let buffer='';
  child.on('error',reject);
  child.stdin.on('error',reject);
  child.stdout.on('data',chunk=>{buffer+=chunk;if(buffer.length>32768)child.kill();});
  child.on('close',code=>{
   const name=/^username=(.+)$/m.exec(buffer)?.[1],secret=/^password=(.+)$/m.exec(buffer)?.[1];
   if(code!==0||!name||!secret)return reject(Error('credential'));
   resolve('Basic '+Buffer.from(name+':'+secret).toString('base64'));
  });
  child.stdin.end('url='+url+'\n\n');
 });
}

// Only an explicitly selected internal Gitea repository may receive the
// credential configured for its own origin. Do not follow redirects.
export async function readForge(repo,identity,forge){
 const {commit,tree}=identity;
 requireMatch(forge&&/^https?:\/\//.test(forge),'specify_gitea_repo');
 const env={...process.env,GIT_TERMINAL_PROMPT:'0'};
 const git=async(...args)=>(await exec('git',args,{cwd:repo,env,timeout:20000})).stdout.trim();
 const origin=await git('remote','get-url','origin'),url=new URL(forge);
 requireMatch(!url.username&&!url.password&&!url.search&&!url.hash
   &&/^\/[a-zA-Z0-9_.-]+\/PI-COFFEEV2$/i.test(url.pathname)
   &&url.href===forge&&origin.replace(/\.git$/,'')===forge,'forge_mismatch');
 const authorization=await credential(repo,origin,env);
 async function read(path){
  const response=await fetch(url.origin+'/api/v1/repos'+url.pathname+'/'+path,{
   headers:{authorization,accept:'application/json'},redirect:'error',signal:AbortSignal.timeout(15000)
  });
  requireMatch(response.ok,'forge_read_failed');
  return response.json();
 }
 const branch=await read('branches/main'),status=await read('commits/'+commit+'/status');
 const required=requirements(branch,status,commit);
 // Some Gitea releases repeat the commit SHA as tree.sha. Compare the actual
 // tree entries by both refs with the root of the checked Git commit.
 const entries=(await git('ls-tree','-z',commit)).split('\0').filter(Boolean).map(row=>{
  const [meta,path]=row.split('\t'),[mode,type,sha]=meta.split(' ');
  return [path,parseInt(mode,8),type,sha];
 });
 for(const id of [commit,tree]){
  const body=await read('git/trees/'+id);
  const rows=body.tree.map(item=>[item.path,parseInt(item.mode,8),item.type,item.sha]);
  requireMatch(body.truncated===false&&body.sha===id&&isDeepStrictEqual(entries.sort(),rows.sort()),'remote_tree');
 }
 const result={main:commit,tree,required,ciState:status.state,ciCount:status.total_count};
 validateRemote(result,identity,await git('ls-remote','--exit-code','origin','refs/heads/main'));
 return result;
}
