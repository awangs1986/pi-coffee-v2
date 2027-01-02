import {lstat,readFile,realpath,stat} from 'node:fs/promises';
import {dirname,resolve} from 'node:path';
import {createHash} from 'node:crypto';
import {execFile} from 'node:child_process';

const refused = () => Error('Personal device requires a verified local ext4 root filesystem');
const unescapePath = (path:string) => path.replace(/\\([0-7]{3})/g,(_,digits)=>String.fromCharCode(parseInt(digits,8)));

/** Deliberately narrow. The operator supplies the UUID from the *previous*
 * trusted inventory. A live device number, inode or symlink alone is not that
 * evidence. No fallback to a writable directory, bind mount or overlay. */
export async function assertPersonalVolume(uuid:string, dev:number, paths:string[],rejectNested=false,
  history?:{path:string;mount:string}) {
  if (!/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/.test(uuid) ||
      !Number.isSafeInteger(dev) || dev<=0 || !paths.length) throw refused();
  const mounts=(await readFile('/proc/self/mountinfo','utf8')).trim().split('\n').map(line=>{
    const fields=line.split(' '),sep=fields.indexOf('-');
    if (sep<6) throw refused();
    return {id:fields[0],device:fields[2],root:fields[3],path:unescapePath(fields[4]),fs:fields[sep+1],
      source:unescapePath(fields[sep+2]),rw:fields[5].split(',').includes('rw')};
  });
  const roots=mounts.filter(row=>row.path==='/'), root=roots[0];
  // Linux new_encode_dev places the 12 major bits between minor bits 0–7
  // and 8–19. Compare only live witnesses, never a previous boot's number.
  const major=(dev>>>8)&0xfff, minor=(dev&0xff)|((dev>>>12)&0xfff00);
  if (roots.length!==1 || dev>0xffffffff || root.device!==major+':'+minor || root.root!=='/' || !root.rw || root.fs!=='ext4' ||
      !root.source.startsWith('/dev/') || (await stat('/')).dev!==dev) throw refused();
  for (const directory of ['/dev','/dev/disk','/dev/disk/by-uuid']) {
    const info=await lstat(directory);
    if (!info.isDirectory() || info.uid!==0 || info.mode&0o022) throw refused();
  }
  const path='/dev/disk/by-uuid/'+uuid, link=await lstat(path);
  if (!link.isSymbolicLink() || link.uid!==0) throw refused();
  const device=await realpath(path), block=await stat(device);
  if (!device.startsWith('/dev/') || device!==await realpath(root.source) || !block.isBlockDevice() ||
      block.uid!==0 || block.rdev!==dev) throw refused();
  for (const file of paths) {
    if (resolve(file)!==file || mounts.some(row=>row.path!=='/' &&
          !(history&&history.path===row.path&&history.mount===row.id&&row.fs==='overlay')&&
          (file===row.path || file.startsWith(row.path+'/') || rejectNested&&row.path.startsWith(file+'/')))) throw refused();
    let parent=file;
    while (!await lstat(parent).catch(error=>{if(error.code!=='ENOENT')throw error;})) parent=dirname(parent);
    if (await realpath(parent)!==parent || (await lstat(parent)).dev!==dev) throw refused();
  }
}

type Block={path:string;type:string;pkname:string|null;uuid:string|null;partuuid:string|null;
  fstype:string|null;wwn:string|null};

/** Only an administrator's independent inventory may opt an already mapped
 * root into this format. Inventory selection is never supplied by the CLI.
 * A by-uuid symlink alone hides duplicate UUIDs, so enumerate other disks too. */
export async function registeredAsset(backup:string,volume:string,original:string,roots:string){
  const hash=(s:string)=>createHash('sha256').update(s).digest('hex');
  const directory='/etc/pi-coffee/personal-volumes';
  for(const path of ['/etc','/etc/pi-coffee',directory]){
    const info=await lstat(path);
    if(!info.isDirectory()||info.uid!==0||info.mode&0o022)throw refused();
  }
  const path=directory+'/'+hash(backup)+'.json',info=await lstat(path);
  if(!info.isFile()||info.nlink!==1||info.size>4096||info.uid!==0||info.mode&0o022)throw refused();
  const raw=await readFile(path,'utf8'),asset=JSON.parse(raw);
  if(asset.schema!==1||asset.volume!==volume||asset.original!==original||asset.roots!==roots||
      !/^(?:device-reclaim-[0-9a-f]{64}|[0-9a-f-]{36})$/.test(asset.epoch)||
      !/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/.test(asset.partition)||
      !/^(?:0x)?[a-f0-9]{16,64}$/i.test(asset.wwn)||/^(?:0x)?0+$/i.test(asset.wwn))throw refused();
  const output=await new Promise<string>((resolve,reject)=>execFile('/usr/bin/lsblk',
    ['--json','--list','--paths','--output','PATH,TYPE,PKNAME,UUID,PARTUUID,FSTYPE,WWN'],
    {encoding:'utf8',env:{LC_ALL:'C'},timeout:5000,maxBuffer:1024*1024},
    (error,out)=>error?reject(refused()):resolve(out)));
  const devices:Block[]=JSON.parse(output).blockdevices;
  if(!Array.isArray(devices)||devices.some(x=>!x.path||!x.type||x.fstype==='ext4'&&!x.uuid))throw refused();
  const partitions=devices.filter(x=>x.uuid?.toLowerCase()===volume||x.partuuid?.toLowerCase()===asset.partition);
  // Count both permitted WWN spellings when excluding clones. Keep the
  // registered spelling requirement for the device admitted below.
  const wwn=asset.wwn.toLowerCase();
  const disks=devices.filter(x=>x.type==='disk'&&x.wwn?.toLowerCase().replace(/^0x/,'')===wwn.replace(/^0x/,''));
  const p=partitions[0];
  if(partitions.length!==1||disks.length!==1||disks[0].wwn?.toLowerCase()!==wwn||p.type!=='part'||p.fstype!=='ext4'||p.uuid!==volume||
     p.partuuid!==asset.partition||!p.pkname||disks[0].path!==resolve('/dev',p.pkname)||
     p.path!==await realpath('/dev/disk/by-uuid/'+volume))throw refused();
  return {digest:hash(raw),epoch:asset.epoch as string};
}
