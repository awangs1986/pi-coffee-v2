import {accessSync,constants,lstatSync} from 'node:fs';
import {execFileSync} from 'node:child_process';
const hook='.githooks/pre-push';
if(!lstatSync(hook,{throwIfNoEntry:false})?.isFile())throw Error('No repository pre-push hook. Git configuration left unchanged.');
accessSync(hook,constants.X_OK);
// Local checkout only; no global Git configuration or shared credentials.
execFileSync('git',['config','--local','core.hooksPath','.githooks'],{stdio:'inherit'});
console.log('Installed repository pre-push verification hook');
