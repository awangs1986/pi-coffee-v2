import {join,isAbsolute} from 'node:path';
import {realpathSync,lstatSync} from 'node:fs';
import {readPrivate} from '../dist/src/shared/maintenance.js';
import {rolloutReport} from './lib/supervisor-handover.mjs';

try{
 const dir=process.argv[2];
 if(process.argv.length!==3||!isAbsolute(dir)||realpathSync(dir)!==dir)throw Error();
 const stat=lstatSync(dir);
 if(!stat.isDirectory()||stat.uid!==process.getuid()||(stat.mode&0o077))throw Error();
 const read=name=>readPrivate(join(dir,name+'.json'),65536);
 const report=rolloutReport(JSON.parse(read('index')),read);
 console.log(JSON.stringify(report,null,2));
 if(report.status!=='REVIEW_REQUIRED')process.exitCode=2;
}catch{
 console.error('Drill evidence unavailable. Preserve the original receipts.');
 process.exitCode=1;
}
