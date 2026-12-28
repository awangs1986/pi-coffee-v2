import {request} from 'node:http';
import {expect,it,vi} from 'vitest';
import {GiteaAuth} from '../src/web/auth.js';
import {WebServer} from '../src/web/server.js';

it.each(['allow-list','fixed routes'])('limits pending logins per socket address on %s without trusting forwarding headers',async mode=>{
 const options={giteaUrl:'http://gitea.invalid',publicUrl:'http://coffee.invalid',clientId:'app',clientSecret:'test',now:()=>Date.now()};
 const web=new WebServer({port:0,hostUrl:'ws://127.0.0.1:1/host',...(mode==='allow-list'?
   {auth:new GiteaAuth({...options,allowedUsers:['alice']})}:{identity:{...options,routes:()=>({})}})});
 const clock=vi.spyOn(Date,'now');
 try{
  await web.start();
  let previous='';
  const begin=(localAddress:string,i:number,cookie='')=>new Promise<number>((resolve,reject)=>{
   const req=request({host:'127.0.0.1',port:web.address().port,path:'/auth/login',localAddress,
    headers:{cookie,'x-forwarded-for':'192.0.2.'+i,forwarded:'for=192.0.2.'+i}},res=>{
    if(i===0)previous=res.headers['set-cookie']![0].split(';')[0];
    res.resume();resolve(res.statusCode!);
   });
   req.on('error',reject);req.end();
  });
  for(let i=0;i<64;i++)expect(await begin('127.0.0.1',i)).toBe(302);
  expect(await begin('127.0.0.1',65)).toBe(429);
  expect(await begin('127.0.0.1',65,previous)).toBe(302);
  expect(await begin('127.0.0.1',65,previous)).toBe(429);
  expect(await begin('127.0.0.2',65)).toBe(302);
  clock.mockReturnValue(Date.now()+601000);
  expect(await begin('127.0.0.1',66)).toBe(302);
 }finally{clock.mockRestore();await web.close();}
});

it('keeps the global cap across sources and returns one slot on a successful claim',async()=>{
 const {OAuthAttempts}=await import('../src/web/oauth-state.js');
 const attempts=new OAuthAttempts();
 for(let i=0;i<1000;i++){
  expect(attempts.begin(String(i),{},1000,0,{peer:'192.0.2.'+(1+i%20)})).toBe(true);
 }
 expect(attempts.begin('excess',{},1000,0,{peer:'192.0.2.30'})).toBe(false);
 expect(attempts.claim('0',1)).toMatchObject({expires:1000});
 expect(attempts.begin('admitted',{},1000,1,{peer:'192.0.2.30'})).toBe(true);
 expect(attempts.claim('excess',1)).toBeUndefined();
});
