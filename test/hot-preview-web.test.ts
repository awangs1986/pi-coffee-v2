import { once } from 'node:events';
import { createServer, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { expect, it } from 'vitest';
import { WebServer } from '../src/web/server.js';
import { USER_HEADER } from '../src/shared/identity.js';

const relative = '/api/conversations/demo/hot-preview';
const query = '?displayMode=compact&projection=1';
const viewKey = 'f'.repeat(64);
const page = {
  hit:true, conversationId:'demo', source:'index', projection:1, coverage:'preview',
  viewKey, displayMode:'compact', truncated:false,
  indexHint:{bindingEpoch:'generation',headRevision:'9007199254740993'},
  entries:[{kind:'assistant',text:'Recent message'}],
};

async function fixture(reply:(response:ServerResponse)=>void) {
  const users:string[]=[];
  const host = createServer((request,response)=>{
    if(request.url==='/api/workspace') {
      response.end(JSON.stringify({capabilities:{hotPreview:1},conversations:[{id:'demo',viewKey}]}));
      return;
    }
    users.push(String(request.headers[USER_HEADER]));
    reply(response);
  });
  host.listen(0,'127.0.0.1');
  await once(host,'listening');
  const route = {hostUrl:'ws://127.0.0.1:'+(host.address() as AddressInfo).port+'/host',hostToken:'test-only',user:'fixture'};
  const web = new WebServer({port:0,...route,identity:{
    giteaUrl:'http://gitea.invalid',publicUrl:'http://coffee.invalid',clientId:'app',clientSecret:'fixture',
    routes:()=>({'1':route}),
    fetch:async url=>String(url).endsWith('access_token')
      ? Response.json({access_token:'synthetic'})
      : Response.json({id:1,login:'alice'}),
  }});
  await web.start();
  const base='http://127.0.0.1:'+web.address().port;
  const start=await fetch(base+'/auth/login',{redirect:'manual'});
  const state=new URL(start.headers.get('location')!).searchParams.get('state');
  const finish=await fetch(base+'/auth/callback?code=demo&state='+state,{redirect:'manual',headers:{cookie:start.headers.get('set-cookie')!.split(';')[0]}});
  const cookie=finish.headers.get('set-cookie')!.split(';')[0];
  const read=(url=relative+query,options:RequestInit={})=>fetch(base+url,{...options,headers:{
    cookie,[USER_HEADER]:'untrusted', 'x-coffee-expected-scope':'gitea-1',...options.headers,
  }});
  return {base,route,users,read,async close(){
    await web.close();host.closeAllConnections();await new Promise<void>(resolve=>host.close(()=>resolve()));
  }};
}

it('forwards the negotiated workspace and hot preview through the verified route only',async()=>{
  const f=await fixture(res=>res.end(JSON.stringify({...page,userScope:'forged'})));
  try {
    expect((await fetch(f.base+relative+query)).status).toBe(401);
    expect((await f.read(relative+query,{method:'POST'})).status).toBe(405);
    expect((await f.read(relative+query+'&userScope=bob')).status).toBe(400);
    expect((await f.read(relative+query+'&displayMode=detailed')).status).toBe(400);
    expect((await f.read(relative+query,{headers:{'x-coffee-expected-scope':'gitea-2'}})).status).toBe(409);
    expect(f.users).toEqual([]);
    expect(await (await f.read('/api/workspace')).json()).toMatchObject({capabilities:{hotPreview:1},conversations:[{id:'demo',viewKey}]});
    const response=await f.read();
    expect(response.status).toBe(200);
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(await response.json()).toEqual({...page,userScope:'gitea-1'});
    expect(f.users).toEqual(['fixture']);
  } finally {await f.close();}
});

it('revalidates the account while the upstream body is in flight',async()=>{
  const waiting=Promise.withResolvers<void>(), release=Promise.withResolvers<void>();
  const f=await fixture(res=>{
    res.write('{');waiting.resolve();
    void release.promise.then(()=>res.end(JSON.stringify(page).slice(1)));
  });
  try {
    const request=f.read();
    await waiting.promise;
    f.route.user='replacement';
    release.resolve();
    const response=await request;
    expect(response.status).toBe(401);
    expect(await response.text()).not.toContain('Recent message');
  } finally {release.resolve();await f.close();}
});

it('never forwards malformed, oversized, cross-task or privileged preview content',async()=>{
  const replies=[
    JSON.stringify({hit:false,entries:page.entries}),
    JSON.stringify({...page,entries:[{kind:'tool',text:'private'}]}),
    JSON.stringify({...page,conversationId:'other'}),
    JSON.stringify({...page,entries:[{kind:'assistant',text:'测'.repeat(25000)}]}),
    'not-json'
  ];
  const f=await fixture(res=>{
    const text=replies.shift()!;
    res.write(text.slice(0,5));res.end(text.slice(5));
  });
  try {
    while(replies.length){
      const response=await f.read();
      expect(await response.json()).toEqual({hit:false,userScope:'gitea-1'});
    }
  } finally {await f.close();}
});
