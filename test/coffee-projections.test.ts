import {expect,it} from 'vitest';
import {projectDesktopEvent} from '../src/host/history-redaction.js';
it('keeps images, handle and command only on the model side of Pi events',()=>{
 const event={type:'tool_execution_end',toolName:'coffee_tools_call',toolCallId:'one',args:{handle:'PRIVATE'},result:{content:[{type:'image',data:'PRIVATE'}]}};
 const result=projectDesktopEvent(event);
 expect(result.toolCallId).toBe('one');
 expect(JSON.stringify(result)).not.toContain('PRIVATE');
 expect(event.args.handle).toBe('PRIVATE');
});

it('projects only a structured failure code for Coffee Tools, including large command results',async()=>{
 const {toolResultOf}=await import('../plugin/runtime/codex/translate.js');
 const raw={status:'refused',reason:'view_only',alias:'PRIVATE',stdout:'PRIVATE'.repeat(3100)};
 const item={type:'mcpToolCall',server:'coffee_tools',tool:'inspect',status:'completed',result:{isError:true,content:[{type:'text',text:JSON.stringify(raw)}]}};
 const result=toolResultOf(item);
 expect(result.isError).toBe(true);
 expect(JSON.stringify(result)).toContain('view_only');
 expect(JSON.stringify(result)).not.toContain('PRIVATE');
 const event=projectDesktopEvent({type:'tool_execution_end',toolName:'coffee_tools_call',result:item.result});
 expect(JSON.stringify(event)).toContain('view_only');
 expect(JSON.stringify(event)).not.toContain('PRIVATE');
 raw.reason='PRIVATE';
 item.result.content[0].text=JSON.stringify(raw);
 expect(JSON.stringify(toolResultOf(item))).not.toContain('PRIVATE');
});

it('removes visual action credentials if Pi cannot receive images',async()=>{
 const {forPiModel}=await import('../plugin/runtime/pi/pi-environment-extension.js');
 const result={isError:false,content:[{type:'text' as const,text:JSON.stringify({frame:'PRIVATE',visual:{clickable:true},controls:[{name:'Open'}]})},{type:'image' as const,mimeType:'image/png',data:'PRIVATE'}]};
 for(const input of [undefined,['text']]){
  const text=JSON.stringify(forPiModel(result,input));
  expect(text).not.toContain('PRIVATE');expect(text).toContain('Open');expect(text).toContain('model_image_unsupported');
 }
 expect(forPiModel(result,['image','text'])).toEqual(result);
});
