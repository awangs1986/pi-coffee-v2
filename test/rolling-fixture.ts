import {cp,mkdtemp,mkdir,readFile,writeFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {WebBusinessController} from '../src/web/business-controller.js';
import {HostBusinessController} from '../src/host/business-controller.js';
import {ToolReleases} from '../src/host/tool-registry/releases.js';
import {artifacts,sha256} from '../scripts/lib/artifacts.mjs';
import {partDigest} from '../scripts/lib/release-combination.mjs';
import {prepareMember,readMember} from '../scripts/lib/release-members.mjs';

const files={handler:'dist/src/web/business.js',logic:'dist/src/host/business.js','runner.inspect':'dist/src/host/tool-registry/inspection.mjs'};
type Side='active'|'target';
export async function rollingFixture({full=false,sameBusiness=false}={}){
 const root=await mkdtemp(join(tmpdir(),'release-members-'));
 const options={packages:join(root,'next'),archive:join(root,'archive')};
 const selection:Record<Side,any>={active:{},target:{}};
 const releases:Record<string,any>={};
 async function view(side:Side){
  const id=side==='active'?1:2,commit=String(id).repeat(40),version='2.0.'+id;
  const dir=side==='active'?join(options.archive,commit,'packages'):options.packages;
  const parts:Record<string,any>={},manifests:Record<string,string>={};
  const save=async(role:string,metadata:object)=>{
   const manifest={formatVersion:1,sourceCommit:commit,role,version,...metadata};
   const bytes=JSON.stringify(manifest),name=commit+'-'+role+'/release.json';
   await writeFile(join(dir,name),bytes);
   manifests[name]=sha256(bytes);
   return manifest;
  };
  for(const role of ['host','web']){
   const base=join(dir,commit+'-'+role);
   const entries=role==='host'?['logic','runner.inspect'] as const:['handler'] as const;
   await mkdir(join(base,'dist/src',role,'tool-registry'),{recursive:true});
   const revision=(key:string)=>sameBusiness&&key!=='runner.inspect'?1:id;
   for(const key of entries){
    const content=key==='runner.inspect'?
      "export const api=1,id='runner.inspect',version='1.0."+id+"';export function inspect(){return {summary:'v"+id+"'}}":
      await readFile(files[key],'utf8')+'\n// '+revision(key);
    await writeFile(join(base,files[key]),content);
   }
   const manifest=await save(role,{runtime:await artifacts(join(base,'dist')),dependencies:{}});
   for(const key of entries){
    const names=[files[key]];
    selection[side][key]={commit,role,files:names};
    parts[key]={kind:key==='logic'?'business':key==='handler'?'web-handler':'plugin',version:'1.0.'+revision(key),digest:partDigest(manifest,names)};
   }
  }
  const folder=join(dir,commit+'-browser/public');
  await mkdir(folder,{recursive:true});
  if(full){
   await cp('dist/public',folder,{recursive:true});
   const generation=side==='active'?'A':'B';
   await writeFile(join(folder,'app.js'),'\nglobalThis.coffeeJourneyBuild='+JSON.stringify(generation)+';\n',{flag:'a'});
  }else{
   await writeFile(join(folder,'index.html'),'<html><head></head><body><script src="/app.js"></script></body></html>');
   await writeFile(join(folder,'app.js'),'export const build='+id);
  }
  await writeFile(join(folder,'release-manifest.json'),JSON.stringify({sourceCommit:commit,version}));
  const browser=await save('browser',{assets:await artifacts(folder)});
  selection[side].client={commit,role:'browser'};
  parts.client={kind:'browser',digest:partDigest(browser)};
  releases[commit]={manifests,version};
  return {commit,version,parts};
 }
 const active=await view('active'),target=await view('target');
 const scope={active,target,selection,releases};
 const receipt={status:'READY',commit:target.commit,scope,combinationSha256:sha256(JSON.stringify(scope))};
 const controllers={host:new HostBusinessController(),web:new WebBusinessController(),tools:new ToolReleases()};
 const prepare=(key:string,side:Side,initial=false)=>prepareMember(controllers,receipt,options,key,side,initial);
 const digest=(key:string)=>readMember(controllers,key,active.parts[key]);
 return {root,controllers,options,receipt,scope,prepare,digest,active,target,async close(){
  await Promise.all([controllers.web.close(),controllers.host.close(),controllers.tools.close()]);
  await rm(root,{recursive:true,force:true});
 }};
}
