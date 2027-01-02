import {it,expect,afterEach,vi} from 'vitest';
import {mkdtemp,mkdir,readFile,readdir,rm,stat,symlink} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {dirname,join} from 'node:path';
import {executeAssistance} from '../src/host/tool-registry/assist.js';
import {assistanceHint,workAssistanceHint,projectModelReport} from '../src/host/tool-registry/client.js';

const env={PI_COFFEE_ASSIST_URL:'http://127.0.0.1:1234/coffee-tools',PI_COFFEE_ASSIST_TOKEN:'fixture-token'};
const png='iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M/wHwAF/gL+XwIGaQAAAABJRU5ErkJggg==';
const observed={status:'observed',view:'v1',controls:[{id:'named'}]};
const visual={...observed,frame:'private-frame',visual:{canWatch:true},guidance:{actions:['click']},
 image:{mimeType:'image/png',data:png}};
function host(reply:object=observed,match:object={}){
 const calls:any[]=[];
 vi.stubGlobal('fetch',async(url:string,init:RequestInit)=>{
  expect(url).toBe(env.PI_COFFEE_ASSIST_URL);
  expect(init.headers).toMatchObject({authorization:'Bearer '+env.PI_COFFEE_ASSIST_TOKEN});
  const body=JSON.parse(String(init.body));
  calls.push(body);
  return Response.json(body.tool==='search'?{matches:[
   {name:'irrelevant',handle:'wrong'},
   {name:body.args.query,handle:'current',description:'fixture',inputSchema:{type:'object',properties:{}},...match}
  ]}:reply);
 });
 return calls;
}
afterEach(()=>vi.unstubAllGlobals());

it.each([
 [['inspect'],'runner.inspect',{}],
 [['exec','windows','Get-Date'],'runner.exec',{environment:'windows',command:'Get-Date'}],
 [['upload','here','there'],'runner.transfer',{direction:'upload',local:'here',remote:'there'}],
 [['download','here','there'],'runner.transfer',{direction:'download',local:'here',remote:'there'}],
 [['desktop.status'],'desktop.status',{}],
 [['desktop.inspect','{"window":"Notes"}'],'desktop.inspect',{window:'Notes'}],
 [['desktop.inspect','{"window":"w1","requestControl":true}'],'desktop.inspect',{window:'w1',requestControl:true}],
 [['desktop.run','{"base":"v1","steps":[{"op":"invoke","ref":"named"}]}'],'desktop.run',{base:'v1',steps:[{op:'invoke',ref:'named'}]}],
] as const)('resolves only the exact SSHME command %j',async(argv,name,args)=>{
 const calls=host();
 expect(await executeAssistance([...argv],env)).toMatchObject({ok:true,report:observed});
 expect(calls).toEqual([
  {tool:'search',args:{query:name},callId:expect.stringMatching(/^[a-f0-9]{64}$/)},
  {tool:'call',args:{handle:'current',arguments:args},callId:expect.stringMatching(/^[a-f0-9]{64}$/)}
 ]);
});

it('shows arguments without issuing input or leaking a handle',async()=>{
 const calls=host({}, {description:'click on image using frame',inputSchema:{properties:{
  steps:{items:{properties:{op:{enum:['invoke','click','doubleClick','drag']},frame:{},x:{}}}}
 }}});
 const result=await executeAssistance(['desktop.run','--help'],env);
 expect(calls).toHaveLength(1);
 expect(result.ok).toBe(true);
 expect(JSON.stringify(result.report)).toContain('invoke');
 expect(JSON.stringify(result.report)).not.toMatch(/click|doubleClick|drag|frame|current|wrong/);
});
it('does not switch to an available runner if the requested desktop capability is absent',async()=>{
 const calls=host({}, {name:'runner.inspect'});
 expect(await executeAssistance(['desktop.inspect','{"window":"Notes"}'],env)).toMatchObject({
  ok:false,report:{status:'refused',dispatch:'not_sent',canReplay:false}
 });
 expect(calls).toHaveLength(1);
});
it('does not replay a failed or uncertain input',async()=>{
 const receipt={status:'effect_unknown',reason:'pending_receipt',dispatch:'unknown',canReplay:false};
 const calls=host(receipt);
 expect(await executeAssistance(['desktop.run','{"base":"v1","steps":[{"op":"invoke","ref":"named"}]}'],env))
  .toEqual({ok:false,report:receipt});
 expect(calls).toHaveLength(2);
});
it('preserves the read-only ambiguous window continuation',async()=>{
 const receipt={status:'refused',reason:'ambiguous_window',observationReceived:true,dispatch:'not_sent',effect:'none',
  resolution:{mode:'read_only',state:'multiple',by:'window_id',count:2},windows:[{id:'w1'},{id:'w2'}],truncated:false};
 host(receipt);
 expect(await executeAssistance(['desktop.inspect','{"window":"Notes"}'],env)).toEqual({ok:true,report:receipt});
});
it('cannot select the server, a target, or a different channel',async()=>{
 const calls=host();
 for(const argv of [['desktop.call','{}'],['desktop.inspect','[]'],['desktop.inspect','{"target":"test"}'],
  ['desktop.run','{"base":"v1","steps":[{"op":"click","frame":"f1","x":1,"y":2}]}']]){
  expect((await executeAssistance(argv,env)).ok).toBe(false);
 }
 await expect(executeAssistance(['desktop.status'],{...env,PI_COFFEE_ASSIST_URL:'http://example.org/coffee-tools'})).rejects.toThrow();
 expect(calls).toHaveLength(0);
});
it('refuses a stale Chat turn and never searches another endpoint',async()=>{
 const fetch=vi.fn(async()=>new Response(null,{status:403}));vi.stubGlobal('fetch',fetch);
 await expect(executeAssistance(['desktop.status'],env)).rejects.toThrow(/unavailable/);
 expect(fetch).toHaveBeenCalledOnce();
});
it('keeps a requested static image in the task images directory without exposing a pixel ticket or bytes',async()=>{
 const root=await mkdtemp(join(tmpdir(),'sshme-image-'));
 try{
  const images=join(root,'images');await mkdir(images,{mode:0o700});
  host(visual);
  const run=(image:boolean)=>executeAssistance(['desktop.inspect',JSON.stringify({window:'Notes',image})],{...env,PI_COFFEE_DATA_ROOT:root});
  const hidden=await run(false);
  expect(await readdir(images)).toEqual([]);
  const saved=await run(true);
  const path=String(saved.report.imagePath);
  expect(dirname(path)).toBe(images);
  expect(await readFile(path)).toEqual(Buffer.from(png,'base64'));
  if(process.platform!=='win32')expect((await stat(path)).mode&0o077).toEqual(0);
  for(const result of [hidden,saved]){
   expect(result.report).toMatchObject(observed);
   expect(JSON.stringify(result)).not.toContain(png);
   expect(JSON.stringify(result)).not.toMatch(/private-frame|fixture-token|click"/);
  }
 }finally{await rm(root,{recursive:true,force:true});}
});
it('keeps the inspection receipt on unavailable images and refuses symlink destinations',async()=>{
 const root=await mkdtemp(join(tmpdir(),'sshme-image-'));
 try{
  const other=join(root,'other');await mkdir(other);
  await symlink(other,join(root,'images'),process.platform==='win32'?'junction':'dir');
  for(const report of [visual,observed]){
   host(report);
   const result=await executeAssistance(['desktop.inspect','{"window":"Notes","image":true}'],{...env,PI_COFFEE_DATA_ROOT:root});
   expect(result.report).toMatchObject({...observed,imageDelivered:false,visualGap:'image_unavailable'});
   expect(result.report).not.toHaveProperty('imagePath');
  }
  expect(await readdir(other)).toEqual([]);
 }finally{await rm(root,{recursive:true,force:true});}
});
it('keeps the personal route in Work, with desktop details only on discovery, and guides explicit Chat through its CLI',()=>{
 expect(workAssistanceHint).toMatch(/Coffee Tools.+origin=sshme.+purpose=sshme/);
 expect(workAssistanceHint).toContain('sshme_reconfirmation_required');
 expect(workAssistanceHint).not.toMatch(/ASSIST_CLI|desktop\.inspect|desktop\.run|requestControl/);
 expect(assistanceHint).toContain('PI_COFFEE_ASSIST_CLI');
 expect(assistanceHint).toMatch(/desktop\.inspect.+desktop\.run.*--help/);
 expect(assistanceHint).not.toContain('request /sshme again');
 expect(projectModelReport(visual,false)).toMatchObject({...observed,imageDelivered:false,visualGap:'model_image_unsupported'});
 expect(projectModelReport({...visual,image:undefined},true)).toMatchObject({...observed,imageDelivered:false,visualGap:'image_unavailable'});
});
