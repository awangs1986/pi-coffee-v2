// Run on a Linux build target with Node >=22.19 and an offline npm CLI.
// No install hooks, remote assets, production state or desktop connections.
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {execFileSync} from 'node:child_process';
import {copyFileSync,existsSync,lstatSync,mkdirSync,mkdtempSync,readFileSync,readdirSync,
  renameSync,rmSync,rmdirSync,unlinkSync,writeFileSync} from 'node:fs';
import {dirname,join,resolve} from 'node:path';
import {tmpdir} from 'node:os';

assert([4,5].includes(process.argv.length),'node build.mjs <R12.tgz> <new-output-directory> [npm-cli.js]');
const [input,out,cli]=process.argv.slice(2).map(s=>resolve(s));
const src=import.meta.dirname;
const sha=b=>createHash('sha256').update(b).digest('hex');
const json=p=>JSON.parse(readFileSync(p,'utf8'));
const base=readFileSync(input);
const r12='b794998938469018f0113117f8bf62d65e10912254df7d6eec4663935bfc29ec';
assert.equal(sha(base),r12,'r12_package_mismatch');
const manifest='FILES.sha256';
const pkg=join(out,'package'),windows=join(pkg,'windows');
const info=json(join(src,'package.json'));
assert.equal(info.name,'@pi-coffee/desktop-provider');
assert.equal(info.version,'0.12.0');
assert.deepEqual(info.bundledDependencies,['ws']);
assert.deepEqual(info.dependencies,{ws:'8.21.3'});
const filename='pi-coffee-desktop-provider-'+info.version+'.tgz';
const archive=join(out,filename);

function inventory(root){
  const files=[];
  function visit(name){
    const file=join(root,name);
    const item=lstatSync(file);
    if(item.isDirectory()){
      for(const n of readdirSync(file))visit(join(name,n));
      return;
    }
    assert(item.isFile()&&!/[\r\n]/.test(name),'unexpected package entry '+name);
    if(name!==manifest)files.push(name);
  }
  visit('');
  return files.sort().map(n=>sha(readFileSync(join(root,n)))+'  '+n+'\n').join('');
}
function copy(name,to=name){
  assert(lstatSync(join(src,name)).isFile(),'not a regular file '+name);
  copyFileSync(join(src,name),join(pkg,to));
}
function unpack(bytes,to){
  mkdirSync(to);
  execFileSync('/usr/bin/tar',['-xzf','-','-C',to,'--strip-components=1'],{input:bytes,env:{PATH:'/usr/bin:/bin'}});
}

mkdirSync(out);
mkdirSync(pkg);
unpack(base,windows);
assert.equal(json(join(windows,'package.json')).version,'0.10.0');
assert.equal(json(join(windows,'node_modules/ws/package.json')).version,info.dependencies.ws);
assert.equal(inventory(windows),readFileSync(join(windows,manifest),'utf8'),'R12 inventory mismatch');
// R12's verified manifest no longer describes its dependency location.
// The final R13 manifest covers both the unchanged Windows source and ws.
unlinkSync(join(windows,manifest));
mkdirSync(join(pkg,'node_modules'));
renameSync(join(windows,'node_modules/ws'),join(pkg,'node_modules/ws'));
rmdirSync(join(windows,'node_modules'));
for(const dir of ['provider','device']){
  mkdirSync(join(pkg,dir));
  for(const item of readdirSync(join(src,dir),{withFileTypes:true})){
    if(!/^[-a-zA-Z0-9_]+[.](?:mjs|d[.]mts)$/.test(item.name))continue;
    copy(join(dir,item.name));
  }
}
for(const f of ['package.json','DEPLOY.md','MAC.md','MAC-RESUME.md','LINUX-SEAT.md','WAYLAND.md','virtual-gnome.md'])copy(f);
for(const f of ['README.md','LICENSE','NOTICE'])if(existsSync(join(src,f)))copy(f);
if(existsSync(join(src,'kwin/LICENSE.cua')))copy('kwin/LICENSE.cua','LICENSE.cua');
for(const name of ['provider/index.mjs','provider/index.d.mts','provider/transport.mjs','provider/deploy.mjs',
    'device/worker.mjs','device/session.mjs','windows/index.mjs','node_modules/ws/LICENSE'])
  assert(existsSync(join(pkg,name)),'missing '+name);
const expected=inventory(pkg);
writeFileSync(join(pkg,manifest),expected,{flag:'wx'});

const scratch=mkdtempSync(join(tmpdir(),'coffee-r13-package-'));
try{
  const env={HOME:scratch,PATH:dirname(process.execPath)+':/usr/local/bin:/usr/bin:/bin',
    npm_config_cache:join(scratch,'cache'),npm_config_userconfig:'/dev/null',npm_config_update_notifier:'false'};
  function npm(cwd,...args){
    return execFileSync(cli?process.execPath:'npm',[...(cli?[cli]:[]),...args,
      '--offline','--ignore-scripts','--no-audit','--no-fund','--json'],{cwd,env,timeout:60000,encoding:'utf8'});
  }
  const [packed]=JSON.parse(npm(pkg,'pack','--pack-destination',scratch));
  assert.equal(packed.filename,filename);
  const bytes=readFileSync(join(scratch,filename));
  const check=join(scratch,'check');
  unpack(bytes,check);
  assert.equal(inventory(check),expected,'npm changed the package inventory');
  assert.equal(readFileSync(join(check,manifest),'utf8'),expected);
  const client=join(scratch,'consumer');
  mkdirSync(client);
  writeFileSync(join(client,'package.json'),'{"name":"coffee-r13-load","private":true}\n');
  npm(client,'install','--no-save','--no-package-lock',join(scratch,filename));
  const smoke=`
    import assert from 'node:assert/strict';
    import {createRequire} from 'node:module';
    import {pathToFileURL} from 'node:url';
    import {dirname,join} from 'node:path';
    import {createDesktopProvider,taskMode} from '@pi-coffee/desktop-provider';
    assert.equal(typeof createDesktopProvider,'function');
    assert.equal(typeof taskMode,'function');
    const root=join(process.cwd(),'node_modules/@pi-coffee/desktop-provider');
    const load=createRequire(join(root,'windows/index.mjs'));
    assert.equal(load('ws/package.json').version,'8.21.3');
    assert.equal(dirname(load.resolve('ws')),join(root,'node_modules/ws'));
    const t=await import(pathToFileURL(join(root,'provider/transport.mjs')));
    assert.equal(typeof t.connect,'function');
    const session=await import(pathToFileURL(join(root,'device/session.mjs')));
    assert.equal(typeof session.openSession,'function');
    const provider=await createDesktopProvider({root:join(process.cwd(),'private'),resolve:async()=>undefined});
    assert.equal(provider.version,'0.12.0');
    await provider.shutdown();
  `;
  execFileSync(process.execPath,['--input-type=module','-e',smoke],{cwd:client,env,timeout:15000});
  writeFileSync(archive,bytes,{flag:'wx'});
  const sha256=sha(bytes);
  writeFileSync(archive+'.sha256',sha256+'  '+filename+'\n',{flag:'wx'});
  console.log(JSON.stringify({version:info.version,filename,sha256,files:expected.trim().split('\n').length,
    inventory:sha(expected),r12,installed:true}));
}finally{rmSync(scratch,{recursive:true,force:true});}
