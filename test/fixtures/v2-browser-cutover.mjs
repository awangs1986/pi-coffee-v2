// Synthetic, headless suite. It never attaches to a user's browser or desktop.
import {chromium} from 'playwright';
import assert from 'node:assert/strict';
import {until} from './v2-work.mjs';

export async function browserCutover({base,calls,users,mode}){
  assert.ok(['control','before-ack','after-ack','preparation','background'].includes(mode));
  const browser=await chromium.launch({headless:true});
  try{
    for(const user of users){
      const ctx=await browser.newContext({viewport:{width:1360,height:850}});
      const page=await ctx.newPage();
      page.setDefaultTimeout(30000);
      const engine=user==='alice'?'pi':'codex';
      const model=engine==='pi'?'fixture-large':'gpt-6.3-astra';
      const errors=[];
      page.on('pageerror',e=>errors.push(e.message.slice(0,100)));
      const get=async path=>{
        const response=await ctx.request.get(base+'/api/'+path);
        assert.equal(response.status(),200,path);
        return response.json();
      };
      const activate=button=>button.click();
      const sessions=id=>page.locator('#session-list [data-session-id="'+id+'"]');
      const choose=async(kind,label)=>{
        await activate(page.locator('#agent-'+kind+'-row'));
        await activate(page.locator('#agent-'+kind+'-pane button').filter({hasText:label}).first());
      };
      let requestId,dropped=false,prompts=0,disconnect;
      const trace=[];
      const record=(dir,f)=>{if(!['event','stats','sessions','sync_hint','tools','workspace','ping','pong'].includes(f.type))trace.push([dir,f.type,f.operation,f.requestId,f.code,f.message?.slice?.(0,75)]);};
      await page.routeWebSocket('**/ws*',client=>{
        const server=client.connectToServer();
        disconnect=()=>{void server.close();void client.close();};
        client.onMessage(message=>{
          const f=JSON.parse(String(message));
          record('client',f);
          if(f.type==='prompt'){requestId=f.requestId;prompts++;}
          server.send(message);
        });
        server.onMessage(message=>{
          const f=JSON.parse(String(message));
          record('host',f);
          if(!dropped&&requestId&&f.requestId===requestId&&f.type==='ack'&&['before-ack','after-ack'].includes(mode)){
            dropped=true;
            if(mode==='after-ack')client.send(message);
            disconnect();
          }else client.send(message);
        });
      });
      if(mode==='preparation')await page.route('**/api/workspace',async route=>{
        const request=route.request();
        if(dropped||request.method()!=='POST'||request.postDataJSON()?.action!=='preparation_start')return route.continue();
        const response=await route.fetch();
        assert.equal(response.status(),202);
        dropped=true;
        disconnect();
        await route.fulfill({response});
      });
      try{
        await page.goto(base+'/auth/login');
        const signIn=await page.getByRole('link',{name:'Sign in as '+user}).getAttribute('href');
        assert.equal(new URL(signIn).origin,base);
        await page.goto(signIn);
        console.log('browser authenticated',user);
        await sessions('side-sample').waitFor();
        await activate(page.locator('#new-task'));
        await activate(page.locator('#agent-menu-btn'));
        await choose('kind','Gitea');
        await choose('engine',engine==='pi'?'Pi':'Codex');
        await choose('model',model);
        await activate(page.locator('#agent-confirm'));
        // Choosing a forge opens its repository picker. Use the registered
        // local sample in the project selector after dismissing the picker.
        await page.locator('#agent-menu').waitFor({state:'hidden'});
        if(await page.locator('#github-close').isVisible())await activate(page.locator('#github-close'));
        assert.equal(await page.locator('#task-kind').inputValue(),'project');
        const project=page.locator('#project-select');
        await project.selectOption({label:'v2-34-sample-work'});
        await page.locator('#start-branch').waitFor({state:'visible'});
        const text='UI-'+user+'-'+mode+(mode==='background'?' V2-34-SLOW':'');
        const before=calls.length;
        await page.locator('#start-branch').fill('main');
        await page.locator('#prompt').fill(text);
        assert.equal(await page.locator('#prompt').inputValue(),text);
        await activate(page.locator('#send'));
        await until(()=>calls.length,n=>n>before,'first provider request');
        assert.equal(calls[before].model,model);
        const work=await until(async()=>(await get('workspace')).conversations.filter(t=>t.workspaceKind==='project'),
          rows=>rows.length===1,'one Work');
        assert.equal(work[0].engine,engine);
        const id=work[0].id;
        assert.ok(requestId);
        if(mode==='background'){
          await activate(sessions('side-sample').locator('.session-main'));
          await until(()=>page.locator('#thread').innerText(),s=>s.includes(user.toUpperCase()+' side-sample'),'other task');
        }
        const receipt=await until(()=>get('conversations/'+id+'/commands?requestId='+requestId),
          result=>result.commands?.[0]?.state==='settled','settled');
        assert.equal(receipt.commands.length,1);
        if(engine==='codex')assert.ok(receipt.commands[0].nativeRunId);
        if(mode==='background'){
          assert.equal((await page.locator('#thread').innerText()).includes(calls[before].id),false);
          await activate(sessions(id).locator('.session-main'));
        }
        await until(()=>page.locator('#thread').innerText(),value=>value.includes(calls[before].id),'browser reply');
        assert.equal(calls.length,before+1);
        assert.equal(prompts,1);
        assert.equal(dropped,['preparation','before-ack','after-ack'].includes(mode));
        const history=await get('conversations/'+id+'/page');
        assert.deepEqual(history.entries.filter(e=>e.kind==='user').map(e=>e.text),[text]);
        const side='side-sample';
        await activate(sessions(side).locator('.session-main'));
        await until(()=>page.locator('#thread').innerText(),value=>value.includes(user.toUpperCase()+' '+side),'side task');
        assert.ok(!(await page.locator('#thread').innerText()).includes(calls[before].id));
        await activate(sessions('history-sample').locator('.session-main'));
        const bottom=()=>page.locator('#scroller').evaluate(el=>el.scrollHeight-el.scrollTop-el.clientHeight);
        await until(()=>page.locator('#thread').innerText(),value=>value.includes('history-sample 85.'),'long history');
        await until(bottom,n=>n<120,'return to latest row');
        await page.locator('#scroller').evaluate(el=>{el.scrollTop=Math.max(50,el.scrollHeight-el.clientHeight-500);});
        await page.locator('#prompt').fill('draft-'+user);
        await page.locator('#file').setInputFiles({name:'note.txt',mimeType:'text/plain',buffer:Buffer.from(user)});
        await page.locator('#attachments').getByText('note.txt',{exact:false}).first().waitFor();
        assert.ok(await bottom()>120,'refresh must not steal scroll position');
        if(mode==='control'){
          const connected=page.waitForEvent('websocket',{timeout:10000});
          disconnect();
          await connected;
          await page.locator('#attachments').getByText('note.txt',{exact:false}).first().waitFor();
          assert.equal(await page.locator('#prompt').inputValue(),'draft-'+user);
        }
        await page.reload();
        await until(()=>page.locator('#prompt').inputValue(),s=>s==='draft-'+user,'same-account draft');
        assert.equal(await page.locator('#attachments').getByText('note.txt',{exact:false}).count(),0);
        assert.equal(prompts,1);
        assert.deepEqual(errors,[]);
        console.log('browser',mode,engine,'nondefault model, first send, receipt, switch and draft passed');
      }catch(error){
        console.error('fixture trace',JSON.stringify(trace.slice(-18)));
        console.error('browser stage',mode,engine,JSON.stringify({prompts,dropped,calls:calls.length,errors}));
        throw error;
      }finally{await ctx.close();}
    }
  }finally{await browser.close();}
}
