// Reuse the fixed-timestamp ZIP32 and USTAR writers from tools/r14/build.mjs.
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {lstatSync,mkdirSync,mkdtempSync,readdirSync,readFileSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {crc32,deflateRawSync,gzipSync} from 'node:zlib';
import {release} from './provider/contract.mjs';

const sha=bytes=>createHash('sha256').update(bytes).digest('hex');
const read=path=>readFileSync(path);
const src=import.meta.dirname;
// ZIP32 with fixed DOS epoch, ASCII names, no comments or optional fields.
// Each header is followed by the exact bytes referenced by its size fields.
function zip(entries){
  const local=[],central=[];
  let offset=0,directorySize=0;
  assert(entries.size<65535);
  for(const [name,data] of entries){
    const path=Buffer.from(name,'ascii');
    const payload=deflateRawSync(data,{level:6});
    const h=Buffer.alloc(30);
    h.writeUInt32LE(0x04034b50,0);
    h.writeUInt16LE(20,4);
    h.writeUInt16LE(8,8);
    h.writeUInt16LE(0x21,12);
    h.writeUInt32LE(crc32(data),14);
    h.writeUInt32LE(payload.length,18);
    h.writeUInt32LE(data.length,22);
    h.writeUInt16LE(path.length,26);
    const c=Buffer.alloc(46);
    c.writeUInt32LE(0x02014b50,0);
    c.writeUInt16LE(20,4);
    h.copy(c,6,4);
    c.writeUInt32LE(offset,42);
    local.push(h,path,payload);
    central.push(c,path);
    offset+=h.length+path.length+payload.length;
    directorySize+=c.length+path.length;
  }
  const end=Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50,0);
  end.writeUInt16LE(entries.size,8);
  end.writeUInt16LE(entries.size,10);
  end.writeUInt32LE(directorySize,12);
  end.writeUInt32LE(offset,16);
  return Buffer.concat([...local,...central,end]);
}

// These npm package paths all fit USTAR; fail rather than truncate a path.
function tgz(files){
 const parts=[];
 const oct=(n,width)=>n.toString(8).padStart(width-1,'0')+'\0';
 for(const [entry,data] of files){
  const name='package/'+entry;
  assert(/^[\x20-\x7e]{1,100}$/.test(name),name);
  const h=Buffer.alloc(512);
  h.write(name);
  const mode=entry==='provider/cli.mjs'?0o755:0o644;
  h.write(oct(mode,8)+oct(0,8)+oct(0,8)+oct(data.length,12)+oct(499162500,12)+'        0',100);
  h.write('ustar\0'+'00',257);
  h.write(oct(h.reduce((a,b)=>a+b,0),7)+' ',148);
  parts.push(h,data,Buffer.alloc((512-data.length%512)%512));
 }
 return gzipSync(Buffer.concat([...parts,Buffer.alloc(1024)]),{level:9});
}
const sorted=files=>new Map([...files.keys()].sort().map(k=>[k,files.get(k)]));
function inventory(files){
 return [...sorted(files)].filter(([k])=>k!=='FILES.sha256').map(([k,data])=>sha(data)+'  '+k+'\n').join('');
}

const json=value=>Buffer.from(JSON.stringify(value,null,2)+'\n');
const pinnedBase='0e3a4744a953e666eb19a26888fee0a4fe9e3dfa6f09d4202a039240f938f5ba';
const usage='node build.mjs <coffee-092.zip> <cu-scheduler.exe> <new-output-dir> read|business|full';
assert.equal(process.argv.length,6,usage);
const [input,binary,directory,profile]=process.argv.slice(2);
assert(['read','business','full'].includes(profile),usage);
const runtime=read(resolve(input));
assert.equal(sha(runtime),pinnedBase,'wrong runtime archive');
const scheduler=read(resolve(binary));
assert(scheduler.length>64&&scheduler.readUInt16LE(0)===0x5a4d,'missing Windows scheduler');
const pe=scheduler.readUInt32LE(60);
assert(pe+6<=scheduler.length&&scheduler.readUInt32LE(pe)===0x4550&&
 scheduler.readUInt16LE(pe+4)===0x8664,'scheduler must be a Windows x64 PE');
assert(scheduler.includes(release.assistant),'scheduler version absent');
const version=release.assistant;
const file='computer-use-'+version+'.zip',providerFile='computer-use-provider-'+version+'.tgz';
const device=new Map(),provider=new Map();
function add(map,path,bytes){
 assert(/^[a-zA-Z0-9_.-]+(?:\/[a-zA-Z0-9_.-]+)*$/.test(path)&&!path.includes('..')&&!map.has(path),path);
 map.set(path,Buffer.from(bytes));
}
function source(path){
 const resolved=join(src,path);
 assert(lstatSync(resolved).isFile(),path);
 return read(resolved);
}
function collect(map,dir,prefix,pattern){
 for(const name of readdirSync(join(src,dir))){
  if(pattern.test(name)&&name!=='profile.mjs')add(map,prefix+name,source(dir+'/'+name));
 }
}

// Only reuse the fixed runtime and notices, never the old worker or relay.
const temp=mkdtempSync(join(tmpdir(),'cu-runtime-'));
try{
 const snapshot=join(temp,'runtime.zip');
 writeFileSync(snapshot,runtime,{flag:'wx'});
 if(process.platform==='win32')execFileSync(join(process.env.SystemRoot,'System32','tar.exe'),['-xf',snapshot,'-C',temp]);
 else execFileSync('unzip',['-q',snapshot,'-d',temp]);
 for(const path of ['LICENSE.cua','LICENSE.node','node.exe','cua/LICENSE','cua/THIRD_PARTY_NOTICES.md',
   'cua/cua-cursor-theme.exe','cua/cua-driver.exe','cua/cua-driver-uia.exe'])add(device,path,read(join(temp,path)));
}finally{rmSync(temp,{recursive:true,force:true,maxRetries:3})}
assert.equal(sha(device.get('cua/cua-driver.exe')),'0501c7247fc07b95ff5c11fe507e807bf3feba3f4757b26e72ffa720b617d102');
assert.equal(sha(device.get('cua/cua-driver-uia.exe')),'a4dca7ae1b55aac26bc1e82d6246c4540bea51bbce0a5d2b2a6f9a4392cd8e23');
add(device,'cu-scheduler.exe',scheduler);
add(device,'LICENSE.scheduler.txt',source('rust/THIRD_PARTY_NOTICES.txt'));
add(device,'Cargo.lock',source('rust/Cargo.lock'));
collect(device,'windows','',/^[-\w]+\.(mjs|ps1|cs)$/);
for(const name of ['guard.ps1','guard.mjs','worker.mjs','once.mjs','desktop.mjs','work.mjs','launcher.mjs','launcher.ps1',
 'processes.mjs','executor.mjs','scheduler.mjs','driver.mjs','writer.mjs','session.ps1','relay.ps1','ssh-pipe.cs','png.mjs','framing.mjs'])
 assert(device.has(name),'missing '+name);

add(provider,'package.json',source('package.json'));
add(provider,'windows/framing.mjs',device.get('framing.mjs'));
const meta=JSON.parse(provider.get('package.json'));
assert.equal(meta.name,'@computer-use/provider');
assert.equal(meta.version,version);
collect(provider,'provider','provider/',/^[-\w]+\.(mjs|d\.mts)$/);
collect(provider,'examples','examples/',/^[-\w]+\.(mjs|mts|json)$/);
add(provider,'COMPATIBILITY.md',source('COMPATIBILITY.md'));
add(provider,'DELIVERY.md',source('DELIVERY.md'));
add(provider,'README.md',source('BUILD.md'));
add(provider,'CLI.md',source('CLI.md'));
add(provider,'TRANSFER.md',source('TRANSFER.md'));
for(const name of ['provider/index.mjs','provider/index.d.mts','provider/deploy.mjs','provider/session.mjs',
 'provider/transfer.mjs','provider/command.mjs','provider/cli.mjs','provider/cli-host.mjs','provider/cli-host.d.mts','examples/cli.mjs',
 'provider/contract.mjs','provider/channel.mjs','examples/standalone.mjs','examples/replies.json'])
 assert(provider.has(name),'missing '+name);

// Pair the worker policy and the exact public caller, including for low-level
// streams where the consumer provisions its own authenticated connection.
const buildId=sha(JSON.stringify([profile,inventory(device),inventory(provider)]));
const identity='export default Object.freeze('+JSON.stringify({profile,buildId})+');\n';
add(device,'profile.mjs',identity);
add(provider,'provider/profile.mjs',identity);
const manifest=json(Object.fromEntries([...sorted(device)].map(([name,b])=>[name,sha(b)])));
add(device,'files.json',manifest);
const zipBytes=zip(sorted(device));
const pins={version,file,profile,buildId,protocol:release.protocol,driverVersion:release.driver,
 schedulerHash:sha(scheduler),hash:sha(zipBytes),manifest:sha(manifest)};
add(provider,'provider/pins.json',json(pins));
add(provider,'FILES.sha256',inventory(provider));
const tarball=tgz(sorted(provider));
function git(...args){
 try{return execFileSync('git',args,{cwd:src,stdio:['ignore','pipe','ignore'],encoding:'utf8'}).trim()||null}
 catch{return null}
}
const commit=process.env.R16_SOURCE_COMMIT||git('rev-parse','HEAD');
const branch=process.env.R16_SOURCE_BRANCH||git('branch','--show-current');
assert(commit===null||/^[0-9a-f]{40}$/.test(commit),'invalid source commit');
assert(branch===null||/^[a-zA-Z0-9_\/.+-]+$/.test(branch),'invalid source branch');
const receipt={...pins,deviceBytes:zipBytes.length,provider:{name:meta.name,version:meta.version,file:providerFile,hash:sha(tarball)},
 source:{commit,branch,lock:sha(device.get('Cargo.lock')),runtime:pinnedBase},
 platform:'windows-x64',deviceNode:'26.14.0',requires:meta.engines,readOnly:profile==='read'};
const artifacts=new Map([[file,zipBytes],[providerFile,tarball],['pins.json',json(pins)],['release.json',json(receipt)],
 ['files.json',manifest]]);
const sums=inventory(artifacts);
const out=resolve(directory);
mkdirSync(out);
for(const [name,bytes] of artifacts)writeFileSync(join(out,name),bytes,{flag:'wx'});
writeFileSync(join(out,'SHA256SUMS'),sums,{flag:'wx'});
console.log(sums.trim());
