import {readFile} from 'node:fs/promises';
import {freemem,totalmem} from 'node:os';
import {resolve,dirname} from 'node:path';
import {getHeapStatistics} from 'node:v8';

const MiB=1024*1024;
export interface HotPressure {
  used?:number;
  available?:number;
  ceiling?:number;
  incomplete?:boolean;
}

/** MemFree ignores the kernel's estimate of readily reclaimable page cache. */
export function availableBytes(meminfo:string){
  const line=/^MemAvailable:\s*(\d+)\s+kB$/m.exec(meminfo);
  if(line)return Number(line[1])*1024;
}
export function workingSet(current:number,stats:string){
  const inactive=Number(/^inactive_file (\d+)$/m.exec(stats)?.[1]??0);
  // Samples are not atomic. A counter larger than the total cannot justify
  // an optimistic estimate of free space.
  return inactive<=current?current-inactive:current;
}

// Linux may report the host's physical RAM inside a smaller cgroup. Follow
// the *current process's* v2 hierarchy, including a bound on a parent slice.
async function memoryFiles(){
  if(process.platform!=='linux')return [];
  const line=(await readFile('/proc/self/cgroup','utf8')).split('\n').find(s=>s.startsWith('0::/'));
  if(!line)return [];
  const root='/sys/fs/cgroup',dirs:string[]=[];
  let dir=resolve(root,'.'+line.slice(3));
  if(dir!==root&&!dir.startsWith(root+'/'))throw Error('unknown memory hierarchy');
  while(dir!==root&&dirs.length<32){dirs.push(dir);dir=dirname(dir);}
  if(dir!==root)throw Error('unknown memory hierarchy');
  dirs.push(root);
  return dirs;
}

export async function hotMemoryPressure():Promise<HotPressure>{
  const heap=getHeapStatistics();
  const {rss,external,heapUsed}=process.memoryUsage();
  const constrained=process.constrainedMemory?.()??0;
  const system=totalmem();
  const ceilings=[system,heap.heap_size_limit,constrained].filter(n=>Number.isFinite(n)&&n>0);
  let used=Math.max(heapUsed/heap.heap_size_limit,constrained>0?rss/constrained:0);
  const linux=process.platform==='linux';
  const bytes=linux?await readFile('/proc/meminfo','utf8').then(availableBytes,()=>undefined):freemem();
  const available=system>0&&bytes!==undefined?bytes/system:undefined;
  let incomplete=false;
  try{
    const dirs=await memoryFiles();
    for(const dir of dirs){
      const limit=await readFile(dir+'/memory.max','utf8').catch((error:NodeJS.ErrnoException)=>{
        // The root is not constrained, and may have no controller files.
        if(dir==='/sys/fs/cgroup'&&error.code==='ENOENT')return 'max';
        throw error;
      });
      if(limit.trim()==='max')continue;
      const max=Number(limit),current=Number(await readFile(dir+'/memory.current','utf8'));
      if(!Number.isFinite(max)||max<=0||!Number.isFinite(current)||current<0)throw Error('unknown memory controller');
      ceilings.push(max);
      const stats=await readFile(dir+'/memory.stat','utf8').catch(()=>'');
      used=Math.max(used,workingSet(current,stats)/max);
    }
  }catch{incomplete=true;}
  const ceiling=Math.min(...ceilings);
  if(!Number.isFinite(ceiling)||!Number.isFinite(used))return {incomplete:true};
  incomplete ||= available===undefined;
  // External buffers count against the actual process budget even though
  // V8 does not include them in heapUsed. Do not compare whole-host RSS to a
  // parent cgroup's physical usage twice.
  used=Math.max(used,(heapUsed+external)/ceiling);
  return {used,available,ceiling:incomplete?Math.min(32*MiB,ceiling*0.05):ceiling*0.05,incomplete};
}
