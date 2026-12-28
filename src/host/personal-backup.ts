import {deviceRecord,refuseReclaim,checkDeviceBinding,volumeRecord,type PersonalDevice} from './personal-device.js';
import {mkdir,lstat,writeFile,realpath} from 'node:fs/promises';
import {renameSync} from 'node:fs';
import {randomUUID} from 'node:crypto';
import {dirname,join,resolve} from 'node:path';
import {NativeWriterCustody} from './native-custody.js';
import {PhysicalWriterFence} from './physical-writer-fence.js';
import {ManagedPublicationGate} from './managed-publication-gate.js';
import {durableFile,durableJson,exists,privateDir,readJson,sha,syncDir} from './restore-files.js';
import {historicalWarning} from './host-data-owner.js';

type PersonalSource = {known:boolean; reason?:string; requalifiedAt?:number};
const refused = () => Error('Personal source requalification refused');
async function directoryIdentity(input:string) {
 const path = resolve(input);
 let parent = path;
 while (!await exists(parent)) parent = dirname(parent);
 const info = await lstat(parent,{bigint:true});
 if (!info.isDirectory() || Number(info.uid) !== process.getuid?.() || info.mode & 0o022n ||
     await realpath(parent) !== parent) throw refused();
 return [path, parent, String(info.dev), String(info.ino)];
}

/** Trusted-owner composition. Custody tracks subprocess lifetime for consistency,
 * not operator identity. No broker, producer registry or role-policy service.
 * External writers remain outside this supported single-Host topology. */
export class PersonalBackup {
 private readonly sources = new Map<string,() => Promise<readonly string[]>>();
 private risk = false;
 private warningObserved = false;
 private constructor(readonly root:string,readonly custody:NativeWriterCustody,readonly fence:PhysicalWriterFence,readonly publicationGate:ManagedPublicationGate,private readonly device?:PersonalDevice){}
 static async open(root:string,device?:PersonalDevice){
  root=resolve(root);const runtime=join(root,'personal');await mkdir(runtime,{recursive:true,mode:0o700});
  const lock=join(runtime,'writers.lock');
  if(device)await checkDeviceBinding(device,join(runtime,'writers'),lock);
  else if(await exists(deviceRecord(root))||await exists(volumeRecord(root,1)))throw refuseReclaim();
  const custody=new NativeWriterCustody(join(runtime,'writers'),{lock,allowUnused:!device,device});
  await mkdir(custody.root,{recursive:true,mode:0o700});
  const gate=new ManagedPublicationGate({path:join(runtime,'publication.json'),groupId:'personal',restoreRoot:join(root,'restore-runtime')});
  const personal = new PersonalBackup(root,custody,new PhysicalWriterFence({lock,custody,publicationGate:gate}),gate,device);
  personal.warningObserved = await exists(join(root,'unmanaged-writer-seen'));
  return personal;
 }
 registerSources(scope:string, paths:() => Promise<readonly string[]>) {
  this.sources.set(scope,paths);
 }
 private get qualification(){return join(this.root,'personal/source-qualification.json');}
 private get revision(){return join(this.root,'personal/unmanaged-revision.json');}
 private warning(){return historicalWarning({backup:this.root,personal:true});}
 private async identity() {
  const warning = this.warning();
  if (!warning || !this.sources.size) throw refused();
  const scopes = [];
  for (const scope of [...this.sources.keys()].sort()) {
   const paths = await this.sources.get(scope)!();
   if (!paths.length) throw refused();
   scopes.push([scope,await Promise.all(paths.map(directoryIdentity))]);
  }
  return sha(JSON.stringify({warning,scopes,root:await privateDir(join(this.root,'personal'))}));
 }
 private lastQualification?:{qualificationAt:string;frozen:boolean};
 qualificationObservation(){
  return this.risk || this.device ? {frozen:true,qualificationAt:this.lastQualification?.qualificationAt??null}:this.lastQualification;
 }
 async sourceProof():Promise<PersonalSource>{
  const proof=await this.checkSource();
  this.lastQualification={qualificationAt:new Date().toISOString(),frozen:!proof.known};
  return proof;
 }
 private async checkSource():Promise<PersonalSource>{
  if (this.device) return {known:false,reason:'Device re-enrollment requires separate backup source review'};
  try {
   this.publicationGate.assertPublication();
  } catch { return {known:false, reason:'recovery_pending'}; }
  try {
   const warning = this.warning(), saved = await exists(this.qualification);
   if (!warning) return saved || this.risk || this.warningObserved || await exists(this.revision)
    ? {known:false,reason:'warning_missing'} : {known:true};
   this.warningObserved = true;
   if (!saved || this.risk) return {known:false,reason:'unmanaged_writer'};
   const {receipt,digest} = await readJson(this.qualification);
   if (receipt?.schema !== 1 || !Number.isSafeInteger(receipt.at) || !/^[0-9a-f-]{36}$/.test(receipt.id) ||
       !/^[0-9a-f]{64}$/.test(receipt.custody) || sha(JSON.stringify(receipt)) !== digest ||
       receipt.identity !== await this.identity()) return {known:false,reason:'source_changed'};
   const audit = await readJson(join(this.root,'personal','source-qualification-'+receipt.id+'.json'));
   if (audit.digest !== digest || sha(JSON.stringify(audit.receipt)) !== digest || this.risk) throw refused();
   return {known:true,requalifiedAt:receipt.at};
  } catch { return {known:false,reason:'source_unverified'}; }
 }
 /** The trusted operator verifies external writers separately. A physical
  * publication lease excludes managed admissions for the entire comparison. */
 async requalify(verify:(challenge:string)=>Promise<boolean>,assertOwner:()=>void=()=>{}):Promise<PersonalSource> {
  if (this.device) throw refused();
  this.publicationGate.assertAdmission();
  const lease = await this.fence.publicationLease();
  const check = () => {assertOwner();this.publicationGate.assertAdmission();lease.assertValid();};
  try {
   check();
   const id = randomUUID(), identity = await this.identity(), custody = await this.custody.settledDigest();
   check();
   if (await verify(sha(JSON.stringify({id,identity,custody}))) !== true) throw refused();
   check();
   if (custody !== await this.custody.settledDigest() || identity !== await this.identity()) throw refused();
   check();
   const receipt = {schema:1,id,identity,custody,at:Date.now()};
   const record = {receipt,digest:sha(JSON.stringify(receipt))};
   await durableJson(join(this.root,'personal','source-qualification-'+id+'.json'),record);
   const pending = join(this.root,'personal','.qualification-'+id);
   await durableJson(pending,record);
   if (identity !== await this.identity()) throw refused();
   check();
   renameSync(pending,this.qualification);
   await syncDir(dirname(this.qualification));
   check();
   this.risk = false;
   const proof = await this.sourceProof();
   if (!proof.known || proof.requalifiedAt !== receipt.at) throw refused();
   check();
   return proof;
  } finally {lease.release();}
 }
 async inventoryConnection(token:string){
  if(!token.trim()||/[\r\n]/.test(token))throw Error('Invalid Host inventory credential');
  const tokenFile=join(this.root,'personal','inventory-token');await durableFile(tokenFile,token);
  return {url:'http://127.0.0.1:0',tokenFile,actor:(process.env.PI_COFFEE_BACKUP_ADMIN?.trim() || "!disabled!")};
 }
 async uncoordinatedWriter(){
  this.risk = true;
  this.fence.invalidate('Uncoordinated native writer');
  await durableJson(this.revision,{id:randomUUID()});
  await writeFile(join(this.root,'unmanaged-writer-seen'),'Uncoordinated native writer; reconcile before capture.\n',
   {mode:0o600,flag:'wx',flush:true}).catch(error=>{if(error.code!=='EEXIST')throw error;});
 }
}
