// Operator-supplied, immutable archives only. No edits to the workspace lockfile.
import {createHash} from 'node:crypto';
import {mkdir,readFile,mkdtemp,writeFile,rename} from 'node:fs/promises';
import {spawnSync} from 'node:child_process';
import {resolve,join} from 'node:path';
import {fileURLToPath} from 'node:url';
const root=fileURLToPath(new URL('../',import.meta.url));
const pins=JSON.parse(await readFile(join(root,'plugin/agents/pi/extras.json'),'utf8'));
const paths=process.argv.slice(2);
if(!paths.length)throw Error('Supply the authorized optional .tgz file');
const base=join(root,'.coffee-extras');
await mkdir(base,{recursive:true,mode:0o700});
for(const path of paths){
  const data=await readFile(resolve(path));
  const digest='sha512-'+createHash('sha512').update(data).digest('base64');
  const name=Object.keys(pins).find(key=>pins[key].integrity===digest);
  if(!name)throw Error('Archive is not a pinned PI Coffee extra');
  const stage=await mkdtemp(join(base,'.stage-'));
  await writeFile(join(stage,'package.json'),'{"private":true}');
  await writeFile(join(stage,'extra.tgz'),data,{flag:'wx'});
  const result=spawnSync('npm',['install','--prefix',stage,'--workspaces=false','--ignore-scripts','--legacy-peer-deps','--no-save','--no-audit','--no-fund','./extra.tgz'],{cwd:stage,stdio:'inherit'});
  if(result.status!==0)throw Error('Unable to install '+name);
  const pkg=JSON.parse(await readFile(join(stage,'node_modules',name,'package.json'),'utf8'));
  if(pkg.name!==name||pkg.version!==pins[name].version)throw Error('Unexpected extra package');
  await rename(stage,join(base,name));
  console.log('Installed',name,pkg.version);
}
