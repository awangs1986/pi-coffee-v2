// Private operator adapter. The owner has just called qualifyCombination in
// status mode. A browser or Agent cannot provide a receipt, path or command.
import {constants} from 'node:fs';
import {access,lstat,open,realpath} from 'node:fs/promises';
import {dirname,isAbsolute,join,resolve} from 'node:path';
import {isDeepStrictEqual} from 'node:util';
import {privateDir,treeDigest} from '../../dist/src/host/restore-files.js';
import {artifacts,dependencyArtifacts,sha256} from './artifacts.mjs';
import {releaseVersion} from './release-version.mjs';

const workspaces=new Map([
 ['pi-coffee-harness','harness'],['pi-coffee-lsp','lsp'],
 ['pi-goalplus','goalplus'],['context-handoff','context-handoff'],
]);
const external=new Set(['pi-subagents','pi-web-access']);
const sha=value=>typeof value==='string'&&/^[a-f0-9]{64}$/.test(value);
const commitId=value=>typeof value==='string'&&/^[a-f0-9]{40}$/.test(value);
const exact=(value,fields)=>value&&typeof value==='object'&&!Array.isArray(value)&&
 isDeepStrictEqual(Object.keys(value).sort(),fields.sort());
function check(ok,reason){if(!ok)throw Error(reason);}

async function regular(path){
 check(typeof path==='string'&&isAbsolute(path)&&path===resolve(path)&&await realpath(path)===path,'Unsafe executor path');
 const info=await lstat(path,{bigint:true});
 check(info.isFile()&&info.nlink===1n&&!(info.mode&0o022n),'Unsafe executor file');
 return info;
}
async function unchanged(path,before){
 const after=await regular(path);
 check(before.dev===after.dev&&before.ino===after.ino&&before.ctimeNs===after.ctimeNs,'Executor file changed');
}

async function pinnedJson(path,expected,protectedRecord=false){
 check(sha(expected),'Missing executor evidence');
 const before=await regular(path);
 if(protectedRecord){
  await privateDir(dirname(path));
  check(before.uid===BigInt(process.getuid())&&(before.mode&0o7777n)===0o600n&&before.size<=65536n,'Unsafe Codex acceptance');
 }
 const file=await open(path,constants.O_RDONLY|constants.O_NOFOLLOW);
 try{
  const info=await file.stat({bigint:true});
  check(info.ino===before.ino&&info.dev===before.dev,'Executor evidence changed');
  const bytes=await file.readFile();
  check(sha256(bytes)===expected,'Executor evidence mismatch');
  await unchanged(path,before);
  return JSON.parse(bytes);
 }finally{await file.close();}
}

async function piRelease(receipt,options,spec,source){
 const {commit,version,extensions}=spec;
 check(Array.isArray(extensions)&&extensions.includes('pi-coffee-harness')&&
  new Set(extensions).size===extensions.length&&extensions.every(name=>workspaces.has(name)||external.has(name)),
  'Invalid Pi extension selection');
 const base=commit+'-host';
 const packages=commit===receipt.commit?options.packages:join(options.archive,commit,'packages');
 check(typeof packages==='string'&&isAbsolute(packages)&&resolve(packages)===packages,'Unsafe executor packages');
 const root=join(packages,base),modules=join(root,'node_modules');
 const manifest=await pinnedJson(join(root,'release.json'),source.manifests?.[base+'/release.json']);
 check(manifest.formatVersion===1&&manifest.state==='staged'&&manifest.role==='host'&&
  manifest.version===version&&manifest.sourceCommit===commit&&manifest.sourceTree===source.tree,'Wrong Host release');
 const entry='@earendil-works/pi-coding-agent/dist/bundle/cli.js';
 const cli={path:join(modules,entry),sha256:manifest.dependencies?.[entry]?.sha256};
 const before=await regular(cli.path);
 check(sha(cli.sha256)&&await treeDigest(cli.path)===cli.sha256,'Pi CLI digest mismatch');
 const selected=[];
 for(const name of extensions){
  const folder=workspaces.get(name);
  const path=folder?join(root,'plugin/agents/pi/extensions',folder):join(modules,name);
  check((await lstat(path)).isDirectory()&&await realpath(path)===path,'Unsafe Pi extension');
  const digest=await treeDigest(path);
  const inventory=manifest.dependencies[name];
  if(folder){
   // Workspace links seal selected roots. Refuse additional files outside
   // those roots before pinning the entire directory for the runtime.
   check(inventory?.link==='../plugin/agents/pi/extensions/'+folder&&inventory.files,'Wrong Pi workspace');
   const files=await artifacts(path);
   check(isDeepStrictEqual(Object.keys(files).sort(),Object.keys(inventory.files).sort())&&
    Object.keys(files).every(key=>files[key]===inventory.files[key].sha256),'Pi workspace content mismatch');
  }
  const packageHash=folder?inventory.files['package.json']?.sha256:manifest.dependencies[name+'/package.json']?.sha256;
  const pkg=await pinnedJson(join(path,'package.json'),packageHash);
  check(pkg.name===name,'Wrong Pi package');
  selected.push({path,sha256:digest,...(name==='pi-coffee-harness'?{commands:['coffee-workspace-jobs']}:{})});
 }
 // Include transitive imports, executable bits and the actual npm workspace
 // link destinations. No candidate JavaScript is imported by this check.
 check(JSON.stringify(await dependencyArtifacts(modules))===JSON.stringify(manifest.dependencies),'Host dependencies changed');
 await unchanged(cli.path,before);
 return {engine:'pi',version,cli,extensions:selected};
}

async function codexRelease({commit,version,combinationSha256,acceptance}){
 check(exact(acceptance,['path','sha256']),'Missing Codex acceptance');
 const row=await pinnedJson(acceptance.path,acceptance.sha256,true);
 check(exact(row,['formatVersion','status','engine','commit','version','actualCliVersion','combinationSha256','cli','probes'])&&
  row.formatVersion===1&&row.status==='passed'&&row.engine==='codex'&&row.commit===commit&&row.version===version&&
  row.combinationSha256===combinationSha256&&releaseVersion(row.actualCliVersion)!=='unknown'&&row.actualCliVersion.split('.').length===3&&
  Array.isArray(row.probes)&&isDeepStrictEqual([...row.probes].sort(),['chat','work'])&&
  exact(row.cli,['path','sha256'])&&sha(row.cli.sha256),'Invalid Codex acceptance');
 const {path,sha256:expected}=row.cli;
 const before=await regular(path);
 check((before.uid===BigInt(process.getuid())||before.uid===0n)&&before.size>0n&&(before.mode&0o111n)&&
  !(before.mode&0o6000n),'Unsafe Codex executable');
 await access(path,constants.X_OK);
 check(await treeDigest(path)===expected,'Codex CLI digest mismatch');
 await unchanged(path,before);
 return {engine:'codex',version,cli:row.cli};
}

export async function qualifiedExecutor(receipt,options,spec){
 const {scope,combinationSha256,recordSha256}=receipt??{};
 const ready=()=>check(receipt?.status==='READY'&&sha(recordSha256)&&receipt.recordSha256===recordSha256&&
  commitId(receipt.commit)&&receipt.commit===scope?.target?.commit&&receipt.version===scope.target.version&&
  receipt.scope===scope&&sha(combinationSha256)&&receipt.combinationSha256===combinationSha256&&
  sha256(JSON.stringify(scope))===combinationSha256&&spec?.combinationSha256===combinationSha256,
  'Executor combination not READY');
 ready();
 const {commit,version,engine}=spec;
 const source=scope.releases?.[commit];
 check(commitId(commit)&&commitId(source?.tree)&&source.version===version&&releaseVersion(version)!=='unknown'&&
  (commit===receipt.commit||sha(source.readyRecord))&&['active','target'].some(side=>
   Object.values(scope.selection?.[side]??{}).some(row=>row.commit===commit)),'Invalid executor source');
 check(['pi','codex'].includes(engine)&&exact(spec,['engine','version','commit','combinationSha256',engine==='pi'?'extensions':'acceptance']),
  'Invalid executor selection');
 const input=structuredClone(spec);
 const artifact=engine==='pi'?await piRelease(receipt,options,input,structuredClone(source)):await codexRelease(input);
 ready();
 check(isDeepStrictEqual(input,spec),'Executor selection changed');
 return artifact;
}
