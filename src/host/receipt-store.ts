import {constants} from 'node:fs';
import {mkdir,lstat,open,realpath} from 'node:fs/promises';
import {join,resolve} from 'node:path';

/** Private Host receipts are kept outside the agent's working directory. */
export async function openReceiptStore(root:string,name:'desktop'|'tools',readOnly=false){
  const dir=resolve(root,'host-receipts');
  if(!readOnly)await mkdir(dir,{recursive:true,mode:0o700});
  const info=await lstat(dir);
  if(!info.isDirectory()||await realpath(dir)!==dir||
    process.platform!=='win32'&&(info.uid!==process.getuid?.()||info.mode&0o077))throw Error('unsafe_receipt_directory');
  const file=join(dir,name+'.sqlite');
  const flags=readOnly?constants.O_RDONLY:constants.O_CREAT|constants.O_RDWR;
  const fd=await open(file,flags|(constants.O_NOFOLLOW??0),0o600);
  try{
   const s=await fd.stat();
   if(!s.isFile()||s.nlink!==1||process.platform!=='win32'&&(s.uid!==process.getuid?.()||s.mode&0o077))throw Error('unsafe_receipt_file');
  }finally{await fd.close();}
  const {DatabaseSync}=await import('node:sqlite');
  return new DatabaseSync(file,{readOnly});
}
