// POSIX deployments use only the bound SSH transport. Constants, package
// digests and a local release manifest are the only sources of shell text.
import {createHash} from 'node:crypto';
import {readFile,readdir,stat} from 'node:fs/promises';
import {isAbsolute,join} from 'node:path';
import {macRelease} from '../device/mac.mjs';

const nodes={
  'Linux/x86_64':['linux-x64.tar.xz',31062912,'cdeb8670a0c81f51b4dc4ac61919f9b1ad917b304bf8221eb939570663d240f8','2f822d544601dfff107f57d945b649d15c5bf6302595735a6bd9cdc7ee9669bd'],
  'Darwin/arm64':['darwin-arm64.tar.gz',50004868,'e7131995759b61a0170b646010d2ad35a5d37b4cb0d471f3e8317eac6f742f3d','ff9365ccf73e95b7ac69867418124973addde63043650c0db96bd6a722c53cd8'],
  'Darwin/x86_64':['darwin-x64.tar.gz',51197448,'c53383238206b9ae4db23c5d8a63645e2e753bec8ab51a49cc81939aa64e9422','25cc84c694014b6c97991915ce3916c331344d7f8f15f73544ae59c05b0778db']
};
const linux={
  version:'0.84.1',bytes:31561207,
  sha256:'59ce8d6038857b7302a50a76ad61465b016dfe82d57122f0a139bbbe6b01f216',
  binary:'a2c1c2de1b92851b8a90d68b5a36c6731638a1ce0b6b6557e81b4b77a7112e23'
};
const guideRelease=Object.freeze({
  version:'0.11.2',bytes:46342,
  sha256:'9ad5e9b3bf5f452150cdcf68fd260ad3897890efb10bf841785d3fbdde12c26b',
  binary:'54bd9f0c39f4e2a6cdcf1da27d638c67f014b68f81c2de0ca3901d1c5fde5bc3'
});
const digest=b=>createHash('sha256').update(b).digest('hex');
const quote=s=>"'"+s.replaceAll("'","'\\''")+"'";
const shell=s=>'exec /bin/sh -ec '+quote(s);
const clean=`umask 077
PATH=/usr/local/bin:/opt/homebrew/bin:/usr/bin:/bin:/usr/sbin:/sbin
export PATH
unset NODE_OPTIONS NODE_PATH TAR_OPTIONS XZ_OPT XZ_DEFAULTS
`;
function runtime(platform,[file,,archive,binary],install,launch=false){
  const mac=platform==='macos';
  return clean+`case "$HOME" in /*) ;; *) exit 12;; esac
base="$HOME/.pi-coffee-desktop-r13"
mkdir -p "$base"
[ ! -L "$base" ] && [ "$(stat ${mac?"-f '%u:%Lp'":"-c '%u:%a'"} "$base")" = "$(id -u):700" ] || exit 12
cd "$base"
coffee_release_sha256() { ${mac?'/usr/bin/shasum -a 256':'/usr/bin/sha256sum'} < "$1" | cut -d ' ' -f 1; }
node="$base/node-${binary}"
[ ! -L "$node" ] && [ ! -d "$node" ] || exit 13
${install?`temp=$(mktemp -d "$base/.node.XXXXXXXX")
trap 'rm -f "$temp/package" "$temp/runtime"; rmdir "$temp"' EXIT
cat > "$temp/package"
[ "$(coffee_release_sha256 "$temp/package")" = "${archive}" ] || exit 13
/usr/bin/tar -xO${mac?'z':'J'}f "$temp/package" "node-v22.23.5-${file.split('.')[0]}/bin/node" > "$temp/runtime"
[ "$(coffee_release_sha256 "$temp/runtime")" = "${binary}" ] || exit 13
chmod 700 "$temp/runtime"
ln "$temp/runtime" "$node" 2>/dev/null || [ -f "$node" ]
`:''}
if [ -f "$node" ]; then
  [ ! -L "$node" ] && [ "$(coffee_release_sha256 "$node")" = "${binary}" ] && [ "$("$node" --version)" = v22.23.5 ] || exit 13
else
  node=$(command -v node || true)
  if [ -z "$node" ] || ! "$node" -e 'const [a,b]=process.versions.node.split(".").map(Number);process.exit(a>22||a===22&&b>=19?0:1)' 2>/dev/null; then
    ${launch?'exit 13':"echo '{\"need\":\"node\"}'; exit 0"}
  fi
fi
`;
}

const driverName=(platform,cua)=>'driver-'+cua.sha256+(platform==='macos'?'/cua-macos/'+cua.version:'')+'/cua-driver';
// Runs in a separate Node invocation on the Mac. The app, driver and
// module names all come from the release, never from the setup request.
async function runSetup({release,driver,guide}){
  const {join}=await import('node:path');
  const {pathToFileURL}=await import('node:url');
  const life=new AbortController();
  for(const event of ['SIGINT','SIGTERM','SIGHUP'])process.once(event,()=>life.abort());
  process.stdout.on('error',()=>life.abort());
  const base=process.cwd();
  const {setupDevice}=await import(pathToFileURL(join(base,'assistant-'+release,'mac-setup.mjs')));
  const result=await setupDevice({action:'start',driver:join(base,driver),guide:join(base,guide),signal:life.signal});
  if(!life.signal.aborted)console.log(JSON.stringify(result));
}
const guideName=()=>`guide-${guideRelease.version}/PI Coffee Setup.app`;
function launchCommand(platform,node,release,files,cua,setup){
  const mac=platform==='macos';
  const driver=driverName(platform,cua);
  const checks=files.map(([name,,digest])=>'verify_coffee_component "assistant-'+release+'/'+name+'" '+digest).join('\n');
  const guide=guideName();
  const program='await ('+runSetup.toString()+')('+JSON.stringify({release,driver,guide})+')';
  const run=setup?`
guide="$base/${guide}"
[ ! -L "guide-${guideRelease.version}" ] && [ ! -L "$guide" ] && [ -d "$guide" ] || exit 15
verify_coffee_component "$guide/Contents/MacOS/CoffeeSetup" ${guideRelease.binary}
/usr/bin/codesign --verify --deep --strict "$guide" || exit 15
exec "$node" --input-type=module -e ${quote(program)}`:
    `exec "$node" "$base/assistant-${release}/worker.mjs"`;
  return shell(runtime(platform,node,false,true)+`
verify_coffee_component() {
  [ ! -L "$1" ] && [ -f "$1" ] && [ "$(coffee_release_sha256 "$1")" = "$2" ] || exit 14
}
[ ! -L "assistant-${release}" ] && [ ! -L "driver-${cua.sha256}" ] || exit 14
${checks}
verify_coffee_component "${driver}" ${mac?cua.cli:cua.binary}
${run}`);
}

// Runs on the destination, with package bytes on stdin. This function is
// self-contained so no deployment script, account or task data is persisted.
async function remote({platform,release,files,cua,upload,guide}){
  const fs=await import('node:fs');
  const {createHash}=await import('node:crypto');
  const {join}=await import('node:path');
  const {pathToFileURL}=await import('node:url');
  const {execFileSync}=await import('node:child_process');
  const hash=bytes=>createHash('sha256').update(bytes).digest('hex');
  const check=(ok,error)=>{if(!ok)throw Error(error)};
  const root=process.cwd(),directory=join(root,'assistant-'+release);
  const exists=p=>fs.lstatSync(p,{throwIfNoEntry:false});
  const regular=(file,digest)=>exists(file)?.isFile()&&hash(fs.readFileSync(file))===digest;
  const install=(temp,dest)=>{
    try{fs.renameSync(temp,dest)}catch(e){if(!['EEXIST','ENOTEMPTY'].includes(e.code))throw e;}
  };
  const temp=()=>fs.mkdtempSync(join(root,'.staging-'));
  const cleanup=d=>fs.rmSync(d,{recursive:true,force:true});
  if(!exists(directory)){
    if(upload!=='assistant')return {need:'assistant'};
    const bytes=fs.readFileSync(0);
    const dir=temp();
    try{
      let offset=0;
      for(const [name,size,digest] of files){
        const slice=bytes.subarray(offset,offset+size);
        check(slice.length===size&&hash(slice)===digest,'assistant_mismatch');
        fs.writeFileSync(join(dir,name),slice,{flag:'wx',mode:0o600});
        offset+=size;
      }
      check(offset===bytes.length,'assistant_mismatch');
      install(dir,directory);
    }finally{cleanup(dir);}
  }
  check(exists(directory)?.isDirectory()&&files.every(([name,,digest])=>
    regular(join(directory,name),digest)),'assistant_mismatch');
  const mac=platform==='macos';
  const dir=join(root,'driver-'+cua.sha256);
  const executable=mac?join(dir,'cua-macos',cua.version,'cua-driver'):join(dir,'cua-driver');
  const macDriver=async options=>{
    const {prepareMacDriver}=await import(pathToFileURL(join(directory,'mac.mjs')));
    return prepareMacDriver(options);
  };
  if(!exists(dir)){
    if(upload!=='driver')return {need:'driver'};
    const bytes=fs.readFileSync(0);
    check(bytes.length===cua.bytes&&hash(bytes)===cua.sha256,'driver_archive_mismatch');
    const staging=temp();
    try{
      const archive=join(staging,'package.tar.gz');
      fs.writeFileSync(archive,bytes,{flag:'wx',mode:0o600});
      if(mac)await macDriver({root:staging,policy:{macArchive:archive}});
      else{
        execFileSync('/usr/bin/tar',['-xzf',archive,'-C',staging,'--strip-components=1'],{timeout:45000,stdio:'ignore'});
        check(regular(join(staging,'cua-driver'),cua.binary),'driver_mismatch');
      }
      fs.unlinkSync(archive);
      install(staging,dir);
    }finally{cleanup(staging);}
  }
  check(exists(dir)?.isDirectory()&&regular(executable,mac?cua.cli:cua.binary),'driver_mismatch');
  if(mac)await macDriver({driver:executable});
  else check(execFileSync(executable,['--version'],{timeout:6000,encoding:'utf8'}).trim()==='cua-driver '+cua.version,'driver_mismatch');
  if(!guide)return {driver:executable};
  check(mac&&process.platform==='darwin','mac_guide_mismatch');
  const destination=join(root,'guide-'+guide.version);
  const app='PI Coffee Setup.app';
  const verify=folder=>{
    const stat=exists(folder);
    const bundle=join(folder,app);
    check(stat?.isDirectory()&&stat.uid===process.getuid()&&(stat.mode&0o777)===0o700&&
      exists(bundle)?.isDirectory()&&exists(join(bundle,'Contents'))?.isDirectory()&&
      exists(join(bundle,'Contents','MacOS'))?.isDirectory()&&
      regular(join(bundle,'Contents','MacOS','CoffeeSetup'),guide.binary),'mac_guide_mismatch');
    try{
      execFileSync('/usr/bin/codesign',['--verify','--deep','--strict',bundle],{timeout:15000,stdio:'ignore'});
    }catch{throw Error('mac_guide_signature_invalid');}
  };
  if(!exists(destination)){
    if(upload!=='guide')return {need:'guide'};
    const bytes=fs.readFileSync(0);
    check(bytes.length===guide.bytes&&hash(bytes)===guide.sha256,'mac_guide_mismatch');
    const staging=temp();
    try{
      execFileSync('/usr/bin/tar',['-xzf','-','-C',staging,app],{input:bytes,timeout:15000,stdio:['pipe','ignore','ignore']});
      verify(staging);
      install(staging,destination);
    }finally{cleanup(staging);}
  }
  verify(destination);
  return {driver:executable,guide:join(destination,app)};
}

async function payload(assets,name,bytes,expected,signal){
  if(!assets||!isAbsolute(assets))throw Error('deployment_asset_missing');
  const path=join(assets,name);
  const s=await stat(path).catch(()=>null);
  if(!s?.isFile())throw Error('deployment_asset_missing');
  if(s.size!==bytes)throw Error('deployment_asset_mismatch');
  const data=await readFile(path,{signal});
  if(digest(data)!==expected)throw Error('deployment_asset_mismatch');
  return data;
}

export async function prepareDeployment({platform,assets,policy={},signal,execute,setup=false}){
  if(!['linux','macos'].includes(platform)||setup&&platform!=='macos')throw Error('platform_mismatch');
  async function send(command,input){
    signal?.throwIfAborted();
    const {code,stdout}=await execute(shell(command),input);
    signal?.throwIfAborted();
    if(code!==0)throw Error(({12:'deployment_directory_not_private',13:'node_mismatch'})[code]??'deployment_failed');
    return String(stdout).trim();
  }
  const [kernel,arch]= (await send(clean+'uname -s; uname -m')).split('\n');
  if(kernel!==(platform==='macos'?'Darwin':'Linux'))throw Error('platform_mismatch');
  const node=nodes[kernel+'/'+arch];
  if(!node)throw Error('unsupported_architecture');
  const device=new URL('../device/',import.meta.url);
  const names=(await readdir(device,{withFileTypes:true})).filter(f=>f.isFile()&&f.name.endsWith('.mjs')).map(f=>f.name).sort();
  if(!names.includes('worker.mjs')||setup&&!names.includes('mac-setup.mjs')||
    names.some(n=>!/^[-a-zA-Z0-9_]+[.]mjs$/.test(n)))throw Error('assistant_missing');
  const parts=await Promise.all(names.map(f=>readFile(new URL(f,device),{signal})));
  const files=parts.map((p,i)=>[names[i],p.length,digest(p)]);
  const release=digest(JSON.stringify(files));
  const cua=platform==='macos'?macRelease:linux;
  let upload,input;
  for(let i=0;i<(setup?5:4);i++){
    const request=JSON.stringify({platform,release,files,cua,upload,guide:setup?guideRelease:undefined});
    const script='('+remote.toString()+')('+request+').then(r=>console.log(JSON.stringify(r)),e=>console.log(JSON.stringify({error:e.message})))';
    const out=await send(runtime(platform,node,upload==='node')+'"$node" --input-type=module -e '+quote(script),input);
    let reply;
    try{reply=JSON.parse(out);}catch{throw Error('deployment_failed');}
    if(reply?.error)throw Error(/^(?:assistant_mismatch|driver_mismatch|driver_archive_mismatch|mac_[a-z_]+)$/.test(reply.error)?reply.error:'deployment_failed');
    if(typeof reply?.driver==='string'&&isAbsolute(reply.driver)&&
       reply.driver.endsWith('/.pi-coffee-desktop-r13/'+driverName(platform,cua))){
      const {macArchive,...settings}=policy;
      if(setup&&reply.guide!==reply.driver.slice(0,-driverName(platform,cua).length)+guideName())
        throw Error('deployment_failed');
      const command=launchCommand(platform,node,release,files,cua,setup);
      return {command,driver:reply.driver,policy:settings};
    }
    upload=reply?.need;
    if(upload==='node')input=await payload(assets,'node-v22.23.5-'+node[0],node[1],node[2],signal);
    else if(upload==='assistant')input=Buffer.concat(parts);
    else if(upload==='guide'&&setup){
      input=await payload(assets,'PI-Coffee-Mac-Setup-'+guideRelease.version+'.tar.gz',
        guideRelease.bytes,guideRelease.sha256,signal);
    }
    else if(upload==='driver'){
      const name=platform==='macos'?macRelease.url.split('/').at(-1):'cua-driver-rs-'+cua.version+'-linux-x86_64.tar.gz';
      input=await payload(assets,name,cua.bytes,cua.sha256,signal);
    }else throw Error('deployment_failed');
  }
  throw Error('deployment_incomplete');
}
