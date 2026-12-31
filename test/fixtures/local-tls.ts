import {execFile} from 'node:child_process';
import {mkdtemp,readFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {promisify} from 'node:util';

let fixture:Promise<{cert:Buffer;key:Buffer}>|undefined;

async function generateTls(){
 const root=await mkdtemp(join(tmpdir(),'coffee-test-tls-'));
 const cert=join(root,'cert.pem'),key=join(root,'key.pem');
 try{
  await promisify(execFile)('openssl',['req','-x509','-newkey','rsa:2048','-nodes','-days','1',
   '-subj','/CN=localhost','-addext','subjectAltName=DNS:localhost,IP:127.0.0.1',
   '-keyout',key,'-out',cert],{timeout:10000});
  return {cert:await readFile(cert),key:await readFile(key)};
 }finally{await rm(root,{recursive:true,force:true});}
}

export function localTls(){return fixture??=generateTls();}
