import assert from 'node:assert/strict'
import {test} from 'node:test'
import {crc32,deflateSync} from 'node:zlib'
import {nestedGnomePointer,pointOnStage} from '../device/virtual-gnome.mjs'
function png(width,height,fill=100){
 const head=Buffer.alloc(13)
 head.writeUInt32BE(width);head.writeUInt32BE(height,4);head[8]=8;head[9]=6
 const chunk=(name,bytes=Buffer.alloc(0))=>{
  const result=Buffer.alloc(12+bytes.length)
  result.writeUInt32BE(bytes.length);result.write(name,4);bytes.copy(result,8)
  result.writeUInt32BE(crc32(result.subarray(4,-4)),8+bytes.length)
  return result
 }
 const pixels=Buffer.alloc(height*(1+width*4),fill)
 for(let i=0;i<height;i++)pixels[i*(1+width*4)]=0
 const data=Buffer.concat([Buffer.from('89504e470d0a1a0a','hex'),chunk('IHDR',head),chunk('IDAT',deflateSync(pixels)),chunk('IEND')])
 return {data:data.toString('base64'),mimeType:'image/png'}
}
test('only a verified isolated GNOME stage can host a second Cua pointer',async()=>{
 const events=[]
 const client={call:async name=>{events.push(name);return {}},close:async()=>true,current:()=>true}
 for(const mode of ['view','background','control']){
  const bridge=await nestedGnomePointer({client,mode,policy:{display:'original'},seat:{},wayland:{}})
  assert.equal(bridge,client)
 }
 const invalid=await nestedGnomePointer({client,mode:'control',policy:{display:'virtual',allowVirtual:true,desktop:'gnome-wayland'},
  seat:{desktop:'gnome-wayland',outerDisplay:':0',env:{}},wayland:{geometry:true,desktop:'gnome'}})
 assert.equal((await invalid.call('click',{x:4,y:5,count:1,delivery_mode:'foreground',capture_id:'stale'})).effect,'none')
 assert.deepEqual(events,[])
})
test('inner window and outer stage must agree on 1:1 geometry, current focus, bounds and pixels',()=>{
 const target={focused:true,bounds:{x:30,y:20,width:60,height:45}}
 const child=png(60,45),stage=png(130,90)
 const outer={bounds:{x:0,y:0,width:130,height:90}}
 const point={x:28,y:23}
 assert.deepEqual(pointOnStage(target,outer,child,stage,point),{x:58,y:43})
 for(const args of [[{...target,focused:false},outer,child,stage,point],
  [target,outer,png(59,45),stage,point],[target,outer,child,png(130,90,200),point],
  [target,outer,child,png(131,90),point],[target,outer,child,stage,{x:61,y:0}],
  [target,outer,child,stage,{x:28,y:-1}]]){
   assert.throws(()=>pointOnStage(...args))
 }
})
test('KWin fallback nonces never leave the adapter, and refusal never triggers a second dispatch',async()=>{
 const title={pid:42,window_id:0xe0000001}
 const calls=[]
 const client={
  async call(name,args){
   calls.push(name)
   assert.equal(args.capture_id,undefined)
   return {...title,screenshot_error:{code:'surface_identity_unproven'}}
  },
  current:()=>true,close:async()=>true
 }
 const valid={current:async()=>true}
 const options={client,seat:{...valid,desktop:'kde-wayland',outerDisplay:':0',env:{}},
   policy:{display:'virtual',desktop:'kde-wayland',allowVirtual:true},mode:'control',
   wayland:{...valid,desktop:'kde',inputGate:true,geometry:true,
    fallbackCapture:async()=>({...png(64,48),source:'kwin_software_window'})}}
 const bridge=await nestedGnomePointer(options)
 const state=await bridge.call('get_window_state',{...title,include_screenshot:true})
 assert.match(state.capture_id,/^nested-kwin:/)
 const request={...title,count:1,delivery_mode:'foreground',capture_id:state.capture_id,x:25,y:22}
 assert.equal((await bridge.call('set_value',request)).effect,'none')
 assert.equal((await bridge.call('click',request)).code,'nested_runtime_missing')
 assert.equal((await bridge.call('click',request)).code,'nested_frame_required')
 assert.deepEqual(calls,['get_window_state'])
 assert.equal(await bridge.close(),true)
 assert.equal(bridge.current(),false)
 assert.equal(await nestedGnomePointer({...options,wayland:{...options.wayland,inputGate:false}}),client)
})
