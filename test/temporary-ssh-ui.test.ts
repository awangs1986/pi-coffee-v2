import {expect,it,vi,afterEach} from 'vitest';
import {temporaryConnections} from '../public/temporary-ssh.js';

afterEach(()=>vi.useRealTimers());
it('keeps discussions, emails and ordinary SSH administration out of the test resource path',()=>{
 const vault=temporaryConnections();
 for(const note of ['解释一下 SSH 密码认证的优缺点','SSH 密码是不是需要加密？','解释 ssh ops@example.org 的命令格式','给 support@example.org 写测试方案','去 ops@one.test 看日志','SSH 用户名和密码为什么要分开传输？']){
  expect(vault.mask(note,'owner','a')).toBe(note);
  expect(vault.take(note,'owner','a').targets).toEqual([]);
 }
});
it('supports explicit, key-only tests and named hosts together with password targets',()=>{
 const vault=temporaryConnections();
 const original='在 ops@web-a:2222 和 ssh://build@[2001:db8::1] 跑测试；另在 192.0.2.10 用户名 admin 密码 "synthetic key" Windows 跑测试';
 const masked=vault.mask(original,'owner','a');
 expect(masked).not.toContain('synthetic');
 const split=vault.take(masked,'owner','a');
 expect(split.targets).toEqual([
  {host:'web-a',username:'ops',platform:'linux',port:2222},
  {host:'2001:db8::1',username:'build',platform:'linux',port:22},
  {host:'192.0.2.10',username:'admin',platform:'windows',port:22,password:'synthetic key'}]);
 expect(split.text).toContain('target=T1');
 expect(split.text).toContain('target=T3');
 expect(split.text).not.toContain('synthetic');
 expect(()=>vault.take(split.text,'owner','a')).toThrow();
});
it('masks typed URI credentials before the host is complete and binds a new Work draft only once',()=>{
 const vault=temporaryConnections();
 let input='去 ssh://ops:';
 for(const c of 'synthetic-pass@server.test 执行测试'){
  input=vault.mask(input+c,'alice',null);
  expect(input).not.toContain('synthetic');
 }
 expect(()=>vault.take(input,'alice','b')).toThrow();
 vault.adopt(input,'alice','a');
 expect(vault.take(input,'alice','a').targets).toMatchObject([{host:'server.test',username:'ops',password:'synthetic-pass'}]);
 vault.adopt(input,'alice','b');
 expect(()=>vault.take(input,'alice','b')).toThrow();
 vault.clear();
 expect(()=>vault.take(input,'alice','a')).toThrow();
});
it('never loses part of a quoted secret, reuses a password after expiry or guesses missing account fields',()=>{
 vi.useFakeTimers();
 const vault=temporaryConnections();
 let draft='ssh ops@server.test 密码 ';
 for(const c of '"synthetic key" 测试'){
  draft=vault.mask(draft+c,'alice','task');
  expect(draft).not.toMatch(/synthetic|key/);
 }
 expect(vault.take(draft,'alice','task').targets[0].password).toBe('synthetic key');
 vi.advanceTimersByTime(600001);
 expect(()=>vault.take(draft,'alice','task')).toThrow();
 const missing=vault.mask('192.0.2.4 密码 synthetic-secret 跑回归','alice','task');
 expect(missing).not.toContain('synthetic-secret');
 expect(()=>vault.take(missing,'alice','task')).toThrow();
});

it('keeps two tabs of the same account independent even when the same target and task names match',()=>{
 const a=temporaryConnections(),b=temporaryConnections();
 const first=a.mask('在 user@demo.test 密码 synthetic-a 跑测试','alice','a');
 const second=b.mask('在 user@demo.test 密码 synthetic-b 跑测试','alice','a');
 expect(()=>b.take(first,'alice','a')).toThrow();
 expect(()=>a.take(second,'alice','a')).toThrow();
 const input=a.take(first,'alice','a');
 expect(input.targets[0].password).toBe('synthetic-a');
 input.forget();
 expect(b.take(second,'alice','a').targets[0].password).toBe('synthetic-b');
 a.clear();b.clear();
});

it('supports compact credentials and allows filling only the missing account without moving a secret',()=>{
 const vault=temporaryConnections();
 const compact=vault.mask('去 192.0.2.11 用户名runner 密码synthetic,example 运行测试','owner','a');
 expect(compact).not.toContain('synthetic');expect(compact).not.toContain('example');
 expect(vault.take(compact,'owner','a').targets[0]).toMatchObject({username:'runner',password:'synthetic,example'});
 const incomplete=vault.mask('去 192.0.2.10 密码 synthetic-password 跑测试','owner','a');
 const complete=incomplete.replace('密码','用户名 runner 密码');
 expect(()=>vault.take(incomplete,'owner','a')).toThrow();
 expect(()=>vault.take(complete.replace('192.0.2.10','192.0.2.11'),'owner','a')).toThrow();
 expect(vault.take(complete,'owner','a').targets[0]).toMatchObject({username:'runner',password:'synthetic-password'});
 vault.clear();
});

it('masks compact punctuation and smart-quoted passwords during typing and paste',()=>{
 for(const [field,secret] of [['!synthetic','!synthetic'],['“synthetic words”','synthetic words'],['‘synthetic words’','synthetic words']]){
  for(const typing of [false,true]){
   const vault=temporaryConnections();
   let text='ssh ops@demo.test 密码';
   for(const piece of typing?[...field]:[field]){
    text=vault.mask(text+piece,'alice','a');
    expect(text).not.toMatch(/synthetic|words/);
   }
   const prepared=vault.take(text,'alice','a');
   expect(prepared.targets).toMatchObject([{host:'demo.test',username:'ops',password:secret}]);
   expect(prepared.text).not.toMatch(/synthetic|words/);
   if(field.startsWith('“'))expect(()=>vault.take(text.slice(0,-1),'alice','a')).toThrow();
   vault.clear();
  }
 }
});

it('uses a named test machine even when separated from its test instruction by a comma',()=>{
 const vault=temporaryConnections();
 for(const text of ['去测试机 runner@192.0.2.10 跑测试','在 runner@192.0.2.10，跑测试']){
  expect(vault.mayUse(text)).toBe(true);
  expect(vault.take(text,'alice','a').targets).toMatchObject([{host:'192.0.2.10',username:'runner'}]);
 }
});

it('refuses ambiguous targets instead of carrying an account to a file name or another server',()=>{
 const vault=temporaryConnections();
 for(const line of ['去 192.0.2.10 用户名 runner，检查 package.json 密码 synthetic',
   '去 192.0.2.10，用户名 runner 检查 package.json 密码 synthetic',
   '去 192.0.2.10 用户名 runner 检查 package.json 密码 synthetic',
   '去 ops@one.test 和 ops@two.test 密码 synthetic']){
  const text=vault.mask(line,'alice','a');
  expect(text).not.toContain('synthetic');
  expect(()=>vault.take(text,'alice','a')).toThrow();
 }
 vault.clear();
});

it('masks incomplete, unbound and ambiguous login material before a draft write',()=>{
 const vault=temporaryConnections();
 const raw=['密码 synthetic-private','密码 "synthetic-private words','ssh ops@server.test 密码 "synthetic-private words','ssh://ops:synthetic-private'];
 for(const line of raw){
  const masked=vault.mask(line,'alice','a');
  expect(masked).not.toMatch(/synthetic|private|words/);
  expect(()=>vault.take(masked,'alice','a')).toThrow();
 }
 const uri=vault.mask('在 ssh://ops:synthetic@extra@server.test:2202 跑测试','alice','a');
 expect(uri).not.toMatch(/synthetic|extra/);
 const prepared=vault.take(uri,'alice','a');
 expect(prepared.targets[0]).toMatchObject({username:'ops',host:'server.test',port:2202,password:'synthetic@extra'});
 expect(prepared.text).not.toMatch(/synthetic|extra/);
 for(const line of ['去 ops@web-a 看日志，同时在默认测试机跑回归','查 ops@web-a 的日志并去专用测试机跑测试','SSH ops@web-a 看日志，再去 ops@db-b 查状态。在测试机跑测试。']){
  expect(vault.mayUse(line)).toBe(false);
  expect(vault.take(line,'alice','a').targets).toEqual([]);
 }
 vault.clear();
});

it('passes literal SSH, SCP and SFTP commands through without assigning a test runner',()=>{
 const vault=temporaryConnections();
 for(const command of [
  "ssh -p 2222 ops@web-a 'npm test'",
  'scp ops@web-a:/srv/pytest/report.json ./result.json',
  'sftp -b scripts/pytest.batch ops@db-b',
  "执行原命令 `ssh ops@db-b 'pytest -q'`",
 ]){
  const draft=vault.mask(command,'owner','work');
  expect(vault.mayUse(draft),command).toBe(false);
  expect(vault.take(draft,'owner','work')).toMatchObject({text:command,targets:[]});
 }
});

it('shows the Work retention choice before sending and respects one-use wording even with pasted secrets',()=>{
 const vault=temporaryConnections();
 for(const [prefix,retention] of [['','conversation'],['这次只用一次，','once'],['仅本次，','once'],['临时借用，','once'],['不要保存，','once'],['this time only: ','once'],
  ['一次性登录，','once'],['仅限此次使用，','once'],['这台只用这一轮，','once'],['不要记住密码，','once'],
  ['只借一次，','once'],['仅供本次使用，','once'],['只允许用这一次，','once'],['用完就删，','once'],
  ['不要存，','once'],['for this request only, ','once'],['only this time, ','once'],['do not store this login, ','once']]){
  const text=vault.mask(prefix+'在 ops@build.test 密码 synthetic-secret 跑测试','alice','work');
  expect(vault.take(text,'alice','work').retention).toBe(retention);
  const [choice]=vault.options(text,'alice','work');
  choice.toggle();
  expect(vault.take(text,'alice','work').retention).toBe('once');
 }
 const first=vault.mask('ops@one.test 密码 synthetic-key 跑测试','alice',null);
 vault.options(first,'alice',null)[0].toggle();
 vault.adopt(first,'alice','first');
 expect(vault.take(first,'alice','first').retention).toBe('once');
 expect(vault.options('HI','alice','work')).toEqual([]);
 vault.clear();
});
it('keeps explicit key-based Work additions without requiring a test verb or taking over SSH shell administration',()=>{
 const vault=temporaryConnections();
 for(const text of ['为本项目保存 SSH 登录 ops@build.test，使用现有密钥',
  '再增加一台 ops@build.test 用来跑 Linux 测试','再加一台 ops@build.test 用于 Windows 回归',
  'Remember SSH connection ops@build.test for this project']){
  expect(vault.mayUse(text),text).toBe(true);
  expect(vault.take(text,'alice','project').targets).toMatchObject([{host:'build.test',username:'ops'}]);
 }
 for(const note of ['给 ops@build.test 增加一台打印机','给 ops@example.org 增加一台路由器','给 ops@build.test 加个人标签','解释如何保存 SSH 登录 ops@build.test',
   '把 ops@build.test 保存到通讯录','去 ops@build.test 查看日志','ssh ops@build.test "npm test"']){
  expect(vault.mayUse(note),note).toBe(false);
 }
});

it('isolates an affirmative key change from unrelated negative clauses',()=>{
 const vault=temporaryConnections();
 for(const note of ['Run tests on ops@build.test, do not deploy, use the existing SSH key',
  '在 ops@build.test 跑测试，不要部署，使用现有密钥']){
  expect(vault.take(note,'alice','work').targets,note).toMatchObject([{keyOnly:true}]);
 }
 expect(()=>vault.take('Run tests on ops@build.test, do not automatically use an SSH key','alice','work')).toThrow();
});

it('keeps one-use credentials out of other connection decisions, without editing the message',()=>{
 const vault=temporaryConnections();
 const text=vault.mask('在 ops@one.test 密码 alpha 跑测试，登录用完即删；记住 SSH ops@two.test 密码 beta','alice','a');
 const split=vault.take(text,'alice','a');
 expect(split.retention).toEqual(['once','conversation']);
 expect(split.text).not.toMatch(/alpha|beta/);
 expect(vault.take(vault.mask('在 ops@one.test 密码 foo 跑测试，登录用完即删','alice','a'),'alice','a').retention).toBe('once');
 expect(vault.take(vault.mask('在 ops@one.test 密码 foo 和 ops@two.test 密码 bar 跑测试，仅本次','alice','a'),'alice','a').retention).toBe('once');
 vault.clear();
});

it('does not pin incomplete fields on preview and treats mixed or detached qualifiers conservatively',()=>{
 const vault=temporaryConnections();
 const incomplete=vault.mask('去 192.0.2.10 密码 synthetic 跑测试','alice','a');
 vault.options(incomplete.replace('密码','用户名 r 密码'),'alice','a');
 expect(vault.take(incomplete.replace('密码','用户名 runner 密码'),'alice','a').targets[0].username).toBe('runner');
 const first='在 ops@one.test 密码 foo',second='在 ops@two.test 密码 bar';
 const prepare=(v:string)=>vault.take(vault.mask(v,'alice','a'),'alice','a').retention;
 expect(prepare("ops@once.test 密码 foo")).toBe("conversation");
 expect(prepare(first+' 留在本对话，登录用完即删')).toBe('once');
 expect(prepare(first+' 留在本对话，'+second+' 仅本次')).toEqual(['conversation','once']);
 expect(prepare(first+' 仅本次，'+second+' 留在本对话')).toEqual(['once','conversation']);
 expect(prepare('不要保存。'+first+'；'+second+' 本轮只用一次')).toBe('once');
 const raw='在 ops@build.test 跑测试';
 vault.options(raw,'alice',null)[0].toggle();vault.adopt(raw,'alice','new');
 expect(vault.take(raw,'alice','new').retention).toBe('once');
 vault.clear();
});

it('does not display part of a URI password as the destination while typing a second at-sign',()=>{
 const vault=temporaryConnections();
 let draft=vault.mask('ssh://ops:synthetic@private-tail.test','alice','work');
 const choices=vault.options(draft,'alice','work');
 expect(choices).toHaveLength(1);
 expect(JSON.stringify(choices)).not.toMatch(/synthetic|private-tail/);
 choices[0].toggle();
 draft=vault.mask(draft+'@actual.test','alice','work');
 const split=vault.take(draft,'alice','work');
 expect(split).toMatchObject({targets:[{host:'actual.test',password:'synthetic@private-tail.test'}],retention:'once'});
 expect(split.text).not.toContain('private-tail');
 vault.clear();
});

it('keeps the endpoint choice when adding the password after selecting once',()=>{
 const vault=temporaryConnections();
 const initial='在 ops@build.test 跑测试';
 vault.options(initial,'alice',null)[0].toggle();
 const draft=vault.mask(initial+' 密码 synthetic','alice',null);
 expect(vault.take(draft,'alice',null).retention).toBe('once');
 vault.adopt(draft,'alice','new');
 expect(vault.take(draft,'alice','new').retention).toBe('once');
 expect(vault.take(initial,'alice','other').retention).toBe('conversation');
 vault.take(draft,'alice','new').forget();
 expect(vault.take(initial,'alice','new').retention).toBe('conversation');
 vault.clear();
});
