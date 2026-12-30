import {boundTransport} from './transport.mjs';
import {prepareDeployment} from './deploy.mjs';

const unavailable=reason=>({state:'unavailable',reason});
const codes=new Set([
 'binding_changed','target_changed','connection_required','ssh_unavailable','deployment_failed',
 'deployment_asset_missing','deployment_asset_mismatch','deployment_directory_not_private','deployment_incomplete',
 'node_mismatch','assistant_missing','assistant_mismatch','driver_archive_mismatch','driver_mismatch',
 'platform_mismatch','unsupported_architecture','desktop_login_required','desktop_locked','desktop_session_changed',
 'mac_app_missing','mac_app_signature_invalid','mac_driver_mismatch','mac_storage_not_private',
 'mac_version_unsupported','mac_probe_failed','mac_guide_mismatch','mac_guide_signature_invalid','guide_launch_failed',
 'guide_not_running','guide_status_invalid','guide_not_started','guide_unavailable','setup_unavailable',
 'guide_capture_unverified','guide_window_required','guide_probe_stopped',
 'mac_permission_identity','mac_daemon_unavailable','mac_daemon_return_unconfirmed','mac_driver_reply_invalid'
]);

// One read, even before Node is provisioned. Pass a bounded snapshot and
// the Mac's own clock to the host. Do not source the file or run its contents.
const statusCommand=`exec /bin/sh -ec '
PATH=/usr/bin:/bin
export PATH
[ "$(uname -s)" = Darwin ] || exit 22
case "$HOME" in /*) ;; *) exit 21;; esac
root="$HOME/.pi-coffee-desktop-r13"
file="$root/guide-status.json"
[ ! -L "$root" ] || exit 21
[ -e "$root" ] || exit 20
uid=$(id -u)
[ -d "$root" ] && [ "$(stat -f "%u:%Lp" "$root")" = "$uid:700" ] || exit 21
[ ! -L "$file" ] || exit 21
[ -e "$file" ] || exit 20
[ -f "$file" ] && [ "$(stat -f "%u:%Lp:%l" "$file")" = "$uid:600:1" ] || exit 21
[ "$(stat -f "%z" "$file")" -le 4096 ] || exit 21
record=$(head -c 4097 "$file")
pid=$(printf "%s" "$record" | plutil -extract pid raw -o - -) || exit 21
case "$pid" in ""|*[!0-9]*) exit 21;; esac
live=0
if pgrep -x -u "$uid" CoffeeSetup | grep -qx "$pid"; then live=$pid; fi
printf "%s %s\\n%s\\n" "$(date +%s)000" "$live" "$record"
'`;

function summarize(record,clock){
 const {state,step,reason,at,pid}=record??{};
 if(!['ready','pending','deferred','unavailable'].includes(state)||
   !['accessibility','screen','verify'].includes(step)||state==='ready'&&step!=='verify')return unavailable('guide_status_invalid');
 if(clock){
  if(!Number.isSafeInteger(pid)||pid<=1||pid>0x7fffffff||!Number.isSafeInteger(at)||at<1||at>clock.now+60000)
   return unavailable('guide_status_invalid');
  if(state==='pending'&&(clock.pid!==pid||clock.now-at>90000))return {state:'deferred',step};
 }
 return {state,step,...(codes.has(reason)?{reason}:{})};
}

function readStatus({code,stdout}){
 if(code===20)return {state:'not_started'};
 if(code===21)return unavailable('guide_status_invalid');
 if(code===22)return unavailable('platform_mismatch');
 if(code!==0)return unavailable('ssh_unavailable');
 const header=/^(\d{13}) (\d{1,10})\n/.exec(stdout);
 if(!header||Buffer.byteLength(stdout)>4124)return unavailable('guide_status_invalid');
 const record=JSON.parse(stdout.slice(header[0].length));
 return summarize(record,{now:Number(header[1]),pid:Number(header[2])});
}

export async function setupMac({action,withConnection,current,assets,signal}={}){
 if(!['start','status'].includes(action))return unavailable('invalid_action');
 if(typeof withConnection!=='function'||typeof current!=='function')return unavailable('connection_required');
 try{
  const transport=boundTransport({platform:'macos',grant:{withConnection},signal,valid:current});
  const execute=async(...args)=>{
   const result=await transport.execute(...args);
   if(signal?.aborted||!await current()||signal?.aborted)throw Error('binding_changed');
   return result;
  };
  if(action==='status')return readStatus(await execute(statusCommand));
  const {command}=await prepareDeployment({platform:'macos',assets:assets??process.env.COFFEE_DESKTOP_ASSETS,signal,execute,setup:true});
  const {code,stdout}=await execute(command);
  if(code!==0)return unavailable(code===15?'mac_guide_mismatch':'guide_launch_failed');
  return summarize(JSON.parse(stdout));
 }catch(e){
  if(signal?.aborted||e?.message==='grant_changed')return unavailable('binding_changed');
  if(e instanceof SyntaxError)return unavailable('guide_status_invalid');
  return unavailable(codes.has(e?.message)?e.message:'setup_unavailable');
 }
}
