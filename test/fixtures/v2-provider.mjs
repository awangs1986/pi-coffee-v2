import {setTimeout as delay} from 'node:timers/promises';
export function localProvider(calls,chooseTool){
function json(res,value,status=200){
  res.writeHead(status,{'content-type':'application/json','cache-control':'no-store'});
  res.end(JSON.stringify(value));
}
return async function provider(req,res){
  const path=new URL(req.url,'http://fixture').pathname;
  if(req.method!=='POST'||!['/v1/chat/completions','/v1/responses'].includes(path)){
    json(res,{},404);
    return;
  }
  try{
    let body='';
    for await(const chunk of req)body+=chunk;
    const input=JSON.parse(body);
    const engine=path.endsWith('/responses')?'codex':'pi';
    const id='fixture-'+(calls.length+1);
    calls.push({id,engine,model:input.model});
    const tool=chooseTool?.(input);
    const slow=body.includes('V2-34-SLOW');
    const text='V2-34 '+engine+' '+id+' complete';
    res.writeHead(200,{'content-type':'text/event-stream'});
    if(engine==='codex'){
      const item=tool?{type:'function_call',id:'fc_'+id,call_id:'call_'+id,name:tool.name,
        ...(tool.namespace?{namespace:tool.namespace}:{}),arguments:JSON.stringify(tool.args),status:'completed'}:{type:'message',id:'message-'+id,role:'assistant',status:'completed',
        content:[{type:'output_text',text,annotations:[]}]};
      const result={id:'response-'+id,object:'response',status:'completed',output:[item],
        usage:{input_tokens:10,output_tokens:5,total_tokens:15}};
      const event=(type,payload)=>res.write('event: '+type+'\ndata: '+JSON.stringify({type,...payload})+'\n\n');
      event('response.created',{response:{...result,status:'in_progress',output:[]}});
      event('response.output_item.added',{output_index:0,item:tool?{...item,status:'in_progress',arguments:''}:{...item,status:'in_progress',content:[]}});
      if(slow)await delay(16000);
      if(tool)event('response.function_call_arguments.delta',{item_id:item.id,output_index:0,delta:item.arguments});
      else event('response.output_text.delta',{item_id:item.id,output_index:0,content_index:0,delta:text});
      event('response.output_item.done',{output_index:0,item});
      event('response.completed',{response:result});
      res.end();
    }else{
      const event=(delta,finish_reason)=>res.write('data: '+JSON.stringify({id,object:'chat.completion.chunk',
        created:1,model:input.model,choices:[{index:0,delta,finish_reason}]})+'\n\n');
      if(tool){
        event({role:'assistant',tool_calls:[{index:0,id:'call_'+id,type:'function',function:{name:tool.name,arguments:JSON.stringify(tool.args)}}]},null);
        event({},'tool_calls');res.end('data: [DONE]\n\n');return;
      }
      event({role:'assistant',content:'V2-34 Pi accepted. '},null);
      if(slow)await delay(16000);
      event({content:text},null);
      event({},'stop');
      res.end('data: [DONE]\n\n');
    }
  }catch{
    if(!res.headersSent)json(res,{error:'Invalid fixture input'},400);
    else res.end();
  }
}
}
