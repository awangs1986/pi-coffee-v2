import {expect,it,vi} from 'vitest';
import {assertPersonalVolume,registeredAsset} from '../src/host/personal-volume.js';
import {createHash} from 'node:crypto';
import {lstat,readFile,realpath,stat} from 'node:fs/promises';

vi.mock('node:fs/promises',()=>({readFile:vi.fn(),stat:vi.fn(),lstat:vi.fn(),realpath:vi.fn()}));
const uuid='f1000000-0000-4000-8000-000000000001';
const root='29 14 8:17 / / rw,relatime - ext4 /dev/sdb1 rw';
it.each(['matching','high minor','different UUID','different mounted device','different mount number','bind alias','untrusted link','wrong root type'])('checks kernel and udev witnesses without touching a real volume (%s)',async fault=>{
 const dev=fault==='high minor'?1050641:2065;
 const mount=fault==='high minor'?root.replace('8:17','8:273'):
  fault==='different mount number'?root.replace('8:17','8:33'):fault==='bind alias'?root+'\n31 29 8:17 /private /home/service rw - ext4 /dev/sdb1 rw':fault==='wrong root type'?root.replace('ext4','overlay'):root;
 vi.mocked(readFile).mockResolvedValue(mount);
 vi.mocked(realpath).mockImplementation(async(path:any)=>path==='/dev/disk/by-uuid/'+uuid?'/dev/sdb1':path);
 vi.mocked(lstat).mockImplementation(async(path:any)=>({
  dev,mode:0o755,isDirectory:()=>!path.includes('by-uuid/'),isSymbolicLink:()=>path.startsWith('/dev/disk/by-uuid/'),
  uid:fault==='untrusted link'&&path.includes('by-uuid/')?1000:0
 } as any));
 vi.mocked(stat).mockImplementation(async(path:any)=>({
  dev,uid:0,isBlockDevice:()=>path==='/dev/sdb1',rdev:fault==='different mounted device'?2049:dev
 } as any));
 const result=assertPersonalVolume(fault==='different UUID'?uuid.replace('f','b'):uuid,dev,['/home/service/data']);
 if(fault==='matching'||fault==='high minor')await expect(result).resolves.toBeUndefined();
 else await expect(result).rejects.toThrow();
});

vi.mock('node:child_process',()=>({execFile:vi.fn((_p,_a,_o,cb)=>cb(null,JSON.stringify({blockdevices:devices})))}));
let devices:any[]=[];
it.each(['verified','duplicate UUID','disk clone','alias of same WWN','replacement','partition','missing WWN','other baseline','writable inventory','replaced root'])(
 'SV-34 requires a unique live partition and an independently owned historical asset (%s)',async fault=>{
 const disk={type:'disk',path:'/dev/sdb',wwn:'0x5000102030405060'};
 const partition={type:'part',path:'/dev/sdb1',pkname:'/dev/sdb',uuid,partuuid:'f1000000-0000-4000-8000-000000000002',fstype:'ext4'};
 const asset={schema:1,original:'a'.repeat(64),epoch:'device-reclaim-'+'a'.repeat(64),volume:uuid,wwn:disk.wwn,partition:partition.partuuid,roots:'f'.repeat(64)};
 devices=[disk,partition];
 if(fault==='duplicate UUID')devices.push({...partition,path:'/dev/sdc1',partuuid:uuid});
 if(fault==='disk clone')devices.push({...disk,path:'/dev/sdc'});
 if(fault==='alias of same WWN')devices.push({...disk,path:'/dev/sdc',wwn:disk.wwn.slice(2)});
 if(fault==='replacement')disk.wwn='0x6000102030405060';
 if(fault==='partition')partition.partuuid=uuid;
 if(fault==='missing WWN')disk.wwn='';
 const path='/etc/pi-coffee/personal-volumes/'+createHash('sha256').update('/example').digest('hex')+'.json';
 vi.mocked(readFile).mockResolvedValue(JSON.stringify(asset));
 vi.mocked(lstat).mockImplementation(async(p:any)=>({
  isDirectory:()=>p!==path,isFile:()=>p===path,uid:0,nlink:1,size:200,mode:fault==='writable inventory'?0o666:0o644,
 } as any));
 vi.mocked(realpath).mockResolvedValue('/dev/sdb1');
 const result=registeredAsset('/example',uuid,fault==='other baseline'?'b'.repeat(64):asset.original,fault==='replaced root'?'6'.repeat(64):asset.roots);
 if(fault==='verified')await expect(result).resolves.toMatchObject({epoch:asset.epoch});
 else await expect(result).rejects.toThrow();
});
