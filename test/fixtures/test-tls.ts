import {execFileSync} from 'node:child_process';
import {mkdtempSync,readFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';

// Fresh loopback TLS material. Never commit a private key, even for a fixture.
export function testTls(){
  const dir=mkdtempSync(join(tmpdir(),'coffee-loopback-'));
  try {
    execFileSync('openssl',['req','-x509','-newkey','rsa:2048','-nodes','-days','1',
      '-subj','/CN=localhost','-addext','subjectAltName=IP:127.0.0.1,DNS:localhost',
      '-keyout','key.pem','-out','cert.pem'],{cwd:dir,stdio:'ignore'});
    return {key:readFileSync(join(dir,'key.pem')),cert:readFileSync(join(dir,'cert.pem'))};
  } finally {
    rmSync(dir,{recursive:true,force:true});
  }
}
