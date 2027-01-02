import {spawn} from 'node:child_process';
import {mkdir,mkdtemp,rm} from 'node:fs/promises';
import {homedir} from 'node:os';
import {join} from 'node:path';
const probes=['probe-navigation-settings.mjs','probe-conversation-models.mjs','probe-completion-icon.mjs','probe-completion-speech.mjs','probe-sidebar-activity.mjs','probe-sidebar-scroll.mjs','probe-streaming-responsiveness.mjs','probe-codex-chat.mjs','probe-attachment-download.mjs','probe-answer-files.mjs','probe-attachment-drafts.mjs','probe-connection-recovery.mjs','probe-idle-recovery.mjs','probe-question-replay.mjs','probe-restart.mjs','probe-conversation-display.mjs','probe-recent-history.mjs','probe-codex-commands.mjs'];
// Check both the real Host model menu and the responsive V2 workbench.
// The design fixture alone cannot detect failures in account or task creation.
probes.push('probe-browser-switch.mjs','probe-composer-model.mjs','probe-v2-design.mjs');
// The backup probe requires the explicit reviewed engine; never download one implicitly.
if(process.env.PI_COFFEE_TEST_RESTIC)probes.push('probe-task-backup.mjs');
if(process.env.PI_COFFEE_REMOTE_P0==='1'||process.argv.includes('--remote'))probes.push('probe-remote-work.mjs');
if(process.argv.includes('--remote'))probes.splice(0,probes.length,'probe-remote-work.mjs','probe-attachment-drafts.mjs','probe-connection-recovery.mjs');
if(process.argv.includes('--list'))console.log(JSON.stringify(probes));
else {
 const base=process.env.PI_COFFEE_CHECK_TMP_ROOT||join(homedir(),'.cache','pi-coffee','checks');await mkdir(base,{recursive:true,mode:0o700});const root=await mkdtemp(join(base,'browser-'));
 try {
  for(const probe of probes){
   console.log('BROWSER '+probe);
   const code=await new Promise(resolve=>{const child=spawn(process.execPath,[join('scripts',probe)],{stdio:'inherit',env:{...process.env,TMPDIR:root,TMP:root,TEMP:root,EVIDENCE_DIR:join(root,probe)}});child.once('error',()=>resolve(1));child.once('exit',code=>resolve(code??1));});
   if(code){process.exitCode=code;break;}
  }
 }finally{await rm(root,{recursive:true,force:true});}
}
