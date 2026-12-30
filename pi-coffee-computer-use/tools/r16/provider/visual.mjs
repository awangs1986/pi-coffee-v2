// Image availability and click authority are deliberately separate. A WGC
// fallback can still be shown, but can never confer a Cua input reference.
export const pixel=op=>['click','doubleClick','drag','scroll'].includes(op);
function removeFrame(result){
 delete result.frame;
 if(Array.isArray(result.commands))result.commands=result.commands.filter(op=>!pixel(op));
 if(result.visual)result.visual={...result.visual,clickable:false,canWatch:false};
}
export function stripVisual(reply,reason){
 const r=reply.result;
 delete reply.image;
 if(reason)r.imageReason=reason;
 if(r.capabilities)r.capabilities={...r.capabilities,image:false};
 removeFrame(r);
}
// Match the Windows PNG cropper's transport limits before any deployment.
// The device also checks the actual window's dimensions when pixels arrive.
const coordinates=['x','y','width','height'];
export function validRegion(region){
 if(!region||typeof region!=='object'||Array.isArray(region)||Object.keys(region).length!==4||
    !coordinates.every(k=>Number.isSafeInteger(region[k])))return false;
 const {x,y,width,height}=region;
 return x>=0&&y>=0&&width>0&&height>0&&x+width<=32768&&y+height<=32768&&width*height<=320000;
}
function sameRegion(expected,actual){
 return validRegion(expected)&&coordinates.every(k=>expected[k]===actual?.[k]);
}
// The Windows cropper always emits a PNG whose dimensions are the requested
// physical pixels. A larger, uncropped fallback must not leave the adapter.
function matchesCrop(image,region){
 if(image?.mimeType!=='image/png'||typeof image.data!=='string'||image.data.length<60)return false;
 const header=Buffer.from(image.data.slice(0,32),'base64');
 const trailer=Buffer.from(image.data.slice(-20),'base64');
 return header.length===24&&header.toString('hex',0,16)==='89504e470d0a1a0a0000000d49484452'&&
  header.readUInt32BE(16)===region.width&&header.readUInt32BE(20)===region.height&&
  trailer.subarray(-12).toString('hex')==='0000000049454e44ae426082';
}
export function deliveredFrame(reply,args,mode){
 const r=reply.result,v=r.visual;
 if(!args.region&&args.image!==true){
  stripVisual(reply);
  return;
 }
 if(!reply.image?.data||args.region&&(!sameRegion(args.region,v?.region)||!matchesCrop(reply.image,args.region))){
  stripVisual(reply,r.imageReason??'image_unavailable');
  return;
 }
 if(mode!=='control'||args.requestControl!==true||r.status!=='observed'||r.access!=='control'||
    args.window!==r.windowId||!args.region||v.source!=='cua'||v.focused!==true||v.clickable!==true||
    typeof r.frame!=='string'||!r.frame||typeof r.view!=='string'||!r.view){
  removeFrame(r);
  return;
 }
 return {base:r.view,frame:r.frame};
}
