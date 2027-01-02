// The editor owns secrets until the Host prepares a single operation. Neither
// a masked draft nor a previously rendered turn can supply a password by itself.
import {randomId} from './ids.js';

// An optional message attachment. Opening or cancelling this form never
// reads or changes the user's saved connections, personal session or target.
export function bindOnceLogin({scope,attach,notify}){
 const field=name=>document.getElementById('once-login-'+name);
 const button=field('btn'),form=field('form'),password=field('password'),method=field('method');
 if(!button||!form)return;
 let owner;
 function reset(){
  owner=undefined;
  form.hidden=true;
  button.setAttribute('aria-expanded','false');
  form.reset();password.value='';password.disabled=false;password.required=true;
 }
 function refresh(){
  const current=scope();
  button.hidden=!current;
  if(owner&&current!==owner)reset();
 }
 function cancel(){
  reset();
  button.focus();
 }
 button.onclick=()=>{
  if(owner){cancel();return;}
  owner=scope();
  if(!owner)return;
  form.reset();password.value='';
  form.hidden=false;
  button.setAttribute('aria-expanded','true');
  field('host').focus();
 };
 field('cancel').onclick=cancel;
 method.onchange=()=>{
  password.disabled=method.value==='key';
  password.required=!password.disabled;
  if(password.disabled)password.value='';
 };
 form.onsubmit=event=>{
  event.preventDefault();
  if(!owner||owner!==scope()){reset();return;}
  const login={host:field('host').value.trim(),username:field('username').value.trim(),
   port:Number(field('port').value),platform:field('platform').value,
   ...(password.disabled?{keyOnly:true}:{password:password.value})};
  password.value='';
  if(!login.host||!login.username||!attach(login)){
   notify('无法附加本次登录，请核对目标是否重复及当前对话状态。');
   return;
  }
  reset();
  document.getElementById('prompt').focus();
 };
 return {refresh,reset,cancel,editing:()=>!form.hidden};
}

const marker=/〔SSH·([a-f0-9-]{36})〕/g;
const leading=/^〔SSH·([a-f0-9-]{36})〕/;
const endpoint=/(?<![\w.-])(?:ssh:\/\/)?(?:([a-z0-9_][\w.-]{0,63})@([a-z0-9][\w.-]{0,252}|\[[a-f0-9:]+\])|(\[[a-f0-9:]+\]|(?:\d{1,3}\.){3}\d{1,3}|[a-z0-9][a-z0-9.-]{0,252}\.[a-z]{2,63}))(?::(\d{1,5}))?/ig;
const user=/(?:用户名|用户|账号|用戶名|登录名|\buser(?:name)?\b)(?:\s*(?:为|是|[：:=])\s*|\s+|(?=[a-z0-9_]))([a-zA-Z0-9_][\w.-]{0,63})/i;
const label=/(?:密码|密碼|口令|\bpass(?:word|wd)?\b)(?:\s*(?:为|是|[：:=])\s*|\s+|(?=[\x21-\x7e“‘]|〔SSH·))/gi;
const quotes=new Map([['"','"'],["'","'"],['“','”'],['‘','’']]);
const hint=/(?:\bssh\b|用户名|账号|用戶名|登录名|\buser(?:name)?\b|@|(?:\d{1,3}\.){3}\d{1,3})/i;
const fail=()=>{throw Error('临时 SSH 信息不完整、目标已改变或凭据已过期，请核对主机、用户名和密码。');};
const keyOf=({host,username,port})=>JSON.stringify([host.toLowerCase(),username,port]);
const choiceKey=(owner,task,target)=>JSON.stringify([owner,task,keyOf(target)]);
function destinations(text){
 const found=[...text.matchAll(endpoint)];
 return found.map((m,i)=>{
  const end=m.index+m[0].length;
  const parts=text.slice(i?found[i-1].index+found[i-1][0].length:0,m.index).split(/[；;。\n]/);
  const before=parts.at(-1);
  const after=text.slice(end,found[i+1]?.index).split(/[；;。\n]/)[0];
  // A username between two addresses belongs to the first one. Never
  // silently copy it onto a following host-shaped filename or server.
  const username=m[1]??after.match(user)?.[1]??(!i||parts.length>1?before.match(user)?.[1]:undefined);
  const port=Number(m[4]??after.match(/(?:端口|\bport\b)\s*[：:=]?\s*(\d+)/i)?.[1]??22);
  const host=(m[2]??m[3]).replace(/^\[|\]$/g,'').replace(/\.+$/,'');
  const context=before+' '+after;
  const platform=/\b(?:windows|win(?:10|11)?|pwsh|powershell)\b|微软系统/i.test(context)?'windows':/\b(?:macos|darwin)\b/i.test(context)?'macos':'linux';
  return {start:m.index,end,target:{host,port,username,platform}};
 });
}
const address=text=>destinations(text).at(-1)?.target;
// Recognize explicit login additions separately from project tests. Leave
// ordinary shell administration and discussions on their native path.
const saveLogin=/(?:保存|记住|添加|新增|增加)\s*(?:这[台个]\s*)?SSH\b|(?:增加|新增|添加|加)一台\s*(?=(?:ssh:\/\/)?[a-z0-9_][\w.-]*@)|\b(?:save|remember|add) (?:this |an? )?SSH (?:login|connection|server)\b/i;
function keyRequest(text){
 if(/^(?:解释|讨论|介绍|说明|请解释|如何|为什么|explain\b|how\b)/i.test(text.trim()))return false;
 if(saveLogin.test(text))return true;
 return /(?:跑|执行|进行|做|运行)(?:一[轮遍次下]|项目|单元|自动化|集成|所有|全部|linux|windows|macos|\s)*(?:回归|测试|验证)|\b(?:run|execute)\s+(?:the\s+)?(?:tests?|regression|pytest|npm test)\b|\b(?:npm (?:run )?test|pytest|vitest)\b/i.test(text);
}
const prior=/\[(?:已分离，)?本轮 SSH target=T\d+\]/;
function requestedHere(text,entry){
 const left=text.slice(0,entry.start).split(/[，,；;。\n]/).at(-1);
 // A literal native command owns its arguments, port and SSH config.
 // Only key-only discovery comes here. Secret fields still use the vault.
 if(/(?:^|[`|&])\s*(?:\/usr\/bin\/)?(?:ssh|scp|sftp)\s/i.test(left))return false;
 const [right,next]=text.slice(entry.end).split(/[；;。\n]/)[0].split(/[，,]/);
 // "测试机 user@host" names a target. A separate instruction to test
 // on the default runner must not attach to an earlier SSH admin task.
 const clause=left.replace(/测试机\s*$/,'')+' '+right;
 if(/测试机|我的电脑|[\/]sshme\b|dedicated (?:runner|test)/i.test(clause))return false;
 return /(?:增加|新增|添加|加)一台\s*$/.test(left)||keyRequest(clause)||!right.trim()&&/^\s*(?:跑|执行|进行|做|运行|run\b|execute\b|npm\b|pytest\b|vitest\b)/i.test(next??'')&&
  !/测试机|我的电脑|[\/]sshme\b|dedicated (?:runner|test)/i.test(next)&&keyRequest(next);
}
// Only an affirmative choice can retire a saved password. A negated
// switch keeps the login unchanged. Reject conflicting or tentative edits
// before preparing a ticket instead of guessing which credential to send.
function explicitKeyLogin(statement){
 const choices=[...statement.matchAll(/(?:使用|采用|用|通过)(?:现有|已有|本机|默认)?\s*(?:SSH\s*)?(?:密钥|私钥)|\b(?:key[- ]only|use\s+(?:(?:an?|the)\s+)?(?:(?:existing|default)\s+)?(?:ssh\s+)?key)\b/gi)];
 if(!choices.length)return false;
 const prefix=statement.slice(0,choices[0].index).split(/[,，]/).at(-1).trimEnd();
 const negative=/(?:别|无需|禁止|避免|勿|不要|不再|不能|不用|不必|不)|\b(?:not|never|no|without|avoid|don['’]t|mustn['’]t|shouldn['’]t|can['’]t)\b/i;
 const negation=prefix.match(negative);
 if(choices.length!==1||/[?？]|是否|能否|如果|假如|\b(?:if|unless|whether|maybe|should)\b/i.test(statement)||
    negation&&negation.index+negation[0].length!==prefix.length)
  throw Error('SSH 认证方式不明确，请单独说明是否切换到密钥。');
 return !negation;
}
function passwordField(text,from){
 const quote=quotes.get(text[from]);
 if(!quote){
  const token=text.slice(from).match(/^[^\s，。；]+/);
  return token&&{secret:token[0],start:from};
 }
 let end=from+1;
 while(end<text.length&&text[end]!==quote){
  if(text[end]==='\\')end++;
  end++;
 }
 return {secret:text.slice(from+1,end),start:from+1};
}

export function temporaryConnections(){
 const values=new Map(),single=new Set();
 function remove(id){
  const item=values.get(id);
  if(item){clearTimeout(item.timer);values.delete(id);single.delete(id);}
 }
 function touch(id,value){
  clearTimeout(value.timer);
  value.expires=Date.now()+600000;
  value.timer=setTimeout(()=>remove(id),600000);
  value.timer.unref?.();
 }
 function mask(raw,owner,task){
  if(!/(?:密码|密碼|口令|passwd|password|\bpass\b|ssh:\/\/)/i.test(raw))return raw;
  function seal(secret,binding,uri){
   const previous=secret.match(leading);
   if(previous){
    const id=previous[1],item=values.get(id),extra=secret.slice(previous[0].length);
    if(extra&&item&&item.owner===owner&&item.task===task){
     if(item.password.length+extra.length<=(item.uri?4360:4096)){item.password+=extra;touch(id,item);}
     else remove(id);
    }
    return previous[0];
   }
   const id=randomId();
   if(values.size>=16)remove(values.keys().next().value);
   if(secret.length<=(uri?4360:4096)){
    const item={owner,task,binding,uri,password:secret};
    values.set(id,item);touch(id,item);
   }
   return '〔SSH·'+id+'〕';
  }
  // A password can itself contain @. Until submission the entire URI tail
  // remains in the tab so a partially typed password cannot become a hostname.
  raw=raw.replace(/ssh:\/\/([\w.-]+):([^\s，。；]+)/gi,(_,name,tail)=>
   'ssh://'+name+':'+seal(tail,undefined,name));
  let out='',at=0;
  for(const match of raw.matchAll(label)){
   if(match.index<at)continue;
   const from=match.index+match[0].length;
   const token=passwordField(raw,from);
   if(!token?.secret)continue;
   const binding=address(raw.slice(0,match.index));
   // Questions such as “SSH 密码是不是需要加密” are not assignments.
   if(!binding&&/(?:为|是)$/.test(match[0])&&/^(?:不是|什么|否|如何|怎么|怎样|哪些|必须)/.test(token.secret))continue;
   out+=raw.slice(at,token.start)+seal(token.secret,binding);
   at=token.start+token.secret.length;
  }
  return out+raw.slice(at);
 }
 function adopt(raw,owner,task){
  if(!task)return;
  for(const [,id] of raw.matchAll(marker)){
   const item=values.get(id);
   if(item&&item.owner===owner&&item.task===null)item.task=task;
  }
  // Bind only this submitted draft's choices to its new Work identity.
  if(single.size)for(const {target} of destinations(raw)){
   if(single.delete(choiceKey(owner,null,target)))single.add(choiceKey(owner,task,target));
  }
 }
 function take(raw,owner,task,preview=false){
  if(prior.test(raw))fail();
  const uriSecrets=new Map();
  const text=raw.replace(/ssh:\/\/([\w.-]+):(〔SSH·([a-f0-9-]{36})〕)/gi,(_,name,token,id)=>{
   const value=values.get(id);
   if(!value||value.owner!==owner||value.task!==task||value.uri!==name||value.expires<=Date.now())fail();
   const split=value.password.lastIndexOf('@');
   if(split<1)fail();
   const host=value.password.slice(split+1);
   if(!/^(?:[a-z0-9][\w.-]{0,252}|\[[a-f0-9:]+\])(?::\d{1,5})?$/i.test(host))fail();
   try{uriSecrets.set(id,decodeURIComponent(value.password.slice(0,split)));}catch{fail();}
   return 'ssh '+name+'@'+host+' 密码 '+token;
  });
  const credentials=[...text.matchAll(marker)];
  const keys=keyRequest(text);
  if(!credentials.length&&!keys&&!text.includes('〔SSH·'))return {text,targets:[],forget(){}};
  if(/ssh:\/\/[^\s/]+:[^\s/]*@/i.test(text)||text.replace(marker,'').includes('〔SSH·'))fail();
  const entries=destinations(text),used=new Set();
  for(const match of credentials){
   const id=match[1],entry=entries.findLast(candidate=>candidate.end<=match.index);
   const value=values.get(id);
   if(!value||!entry?.target.username||entry.id||used.has(id)||value.owner!==owner||value.task!==task||
     !value.password||value.expires<=Date.now())fail();
   // A missing login can be supplied without disclosing the password again.
   // A known host, user or port cannot be reassigned by moving a marker.
   const before=text[match.index-1];
   if(quotes.has(before)&&text[match.index+match[0].length]!==quotes.get(before))fail();
   if(entries.some(other=>!other.id&&other.end<=entry.start&&!/[，,；;。\n]/.test(text.slice(other.end,entry.start))))fail();
   if(!value.binding&&!value.uri||value.uri&&!uriSecrets.has(id))fail();
   if(value.binding&&(value.binding.host!==entry.target.host||value.binding.port!==entry.target.port||
       value.binding.username&&value.binding.username!==entry.target.username))fail();
   if(!preview)value.binding={...entry.target};
   entry.id=id;entry.startMarker=match.index;entry.endMarker=match.index+match[0].length;
   entry.target.password=uriSecrets.get(id)??value.password;
   if(!entry.target.password||entry.target.password.length>4096||/[\x00\r\n]/.test(entry.target.password))fail();
   used.add(id);
  }
  const targets=[],modes=[],seen=new Set();
  // A single-use instruction on a line without an endpoint covers the list.
  const detached=text.split(/[；;。\n]/).some(part=>oneUse(part)&&!destinations(part).length);

  let out='',at=0;
  for(const entry of entries){
   const {target,end,id,startMarker,endMarker}=entry;
   if(!id&&(!keys||!target.username||!requestedHere(text,entry)))continue;
   if(!id){
    const after=text.slice(end).split(/[；;。\n]/)[0];
    const before=text.slice(0,entry.start).split(/[；;。\n]/).at(-1);
    // Use a separate authentication choice only for an unambiguous login.
    const statement=before+' '+after;
    if(explicitKeyLogin(statement)){
     if(destinations(statement).some(e=>e.target.username))fail();
     target.keyOnly=true;
    }
   }
   const key=keyOf(target);
   if(seen.has(key)){if(id)fail();continue;}
   if(targets.length>=8||!Number.isInteger(target.port)||target.port<1||target.port>65535)fail();
   seen.add(key);targets.push(target);
   const statement=segment(text,entry.start);
   // Using a key for one test must not retire an existing password.
   const locked=detached||oneUse(statement)||!!target.keyOnly&&!saveLogin.test(statement);
   // A password may be typed after the user has already selected once.
   // URI endpoints stay sealed until submission and use their opaque ID.
   const choice=uriSecrets.has(id)?id:choiceKey(owner,task,target);
   modes.push({key:choice,locked,host:target.host,username:target.username,port:target.port});
   out+=text.slice(at,startMarker??end)+(id?'[已分离，本轮 SSH target=T':' [本轮 SSH target=T')+targets.length+']';
   at=endMarker??end;
  }
  const keep=modes.map(m=>m.locked||single.has(m.key)?'once':'conversation');
  const retention=keep.every(k=>k===keep[0])?keep[0]:keep;
  return {text:out+text.slice(at),targets,retention,modes,forget:()=>{
   used.forEach(remove);for(const m of modes)single.delete(m.key);
  }};
 }
 function mayUse(text){
  return text.includes('〔SSH·')||prior.test(text)||hint.test(text)&&keyRequest(text)&&destinations(text).some(e=>e.target.username&&requestedHere(text,e));
 }
 // A semicolon or line break unambiguously separates the two logins.
 // For an unqualified list a shared "once" restricts the whole list.
 function segment(text,start){
  const before=text.slice(0,start).split(/[；;。\n]/).at(-1);
  const after=text.slice(start).split(/[；;。\n]/)[0];
  const block=before+after;
  if(oneUse(block)){
   // A comma alone is not a reliable boundary. Restore a positive
   // choice only when this clause names just one login and says so.
   const own=before.split(/[,，]/).at(-1)+after.split(/[,，]/)[0];
   const qualifiers=block.split(/[,，]/).filter(oneUse);
   if(qualifiers.length&&qualifiers.every(part=>destinations(part).length===1)&&
      destinations(own).length===1&&/(?:留在|保留在|存到)本对话/.test(own)&&!oneUse(own))return own;
  }
  return block;
 }
 function oneUse(text){
  text=text.replace(endpoint," ");
  const only=/(?:仅|只)(?:允许)?(?:供|借用?|限|用|在|用于)?(?:本次|此次|这次|这一次|这一轮|本轮|一次)|一次性|这次用完|用完(?:就|后|即|立即)?(?:删|清除|移除|忘记)|(?:不|别|无需)(?:要|再)?(?:将|把)?(?:此|这组|这个)?(?:登录|凭据|密码|连接)?(?:长期|永久)?(?:保存|留存|记住|保留|记录|存)|临时(?:借用|使用|测试|连接)/;
  const ephemeral=/\b(?:once|this (?:time|turn|request) only|only (?:for )?this (?:time|turn|request)|one[- ](?:time|off)|(?:do not|don['’]t) (?:save|remember|store))\b/i;
  return only.test(text)||ephemeral.test(text);
 }
 function options(text,owner,task){
  if(!mayUse(text))return [];
  try{
   const {modes=[]}=take(text,owner,task,true);
   return modes.map(({key,locked,host,username,port},i)=>({
    // An unfinished URI may still have another @ in its password. Never
    // mirror a tentative host into the visible label or accessibility tree.
    label:values.get(key)?.uri?username+' · SSH #'+(i+1):username+'@'+host+(port===22?'':':'+port),
    locked,once:locked||single.has(key),
    toggle(){if(!locked){if(single.has(key))single.delete(key);else single.add(key);}}
   }));
  }catch{return [];}
 }
 return {mask,take,adopt,mayUse,options,clear(){[...values.keys()].forEach(remove);single.clear();}};
}
