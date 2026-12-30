// The original File goes through the ordinary upload channel unchanged.
// Only the model preview competes with the text in the WebSocket frame.
import {uploadManifest} from './uploaded-files.js';

export const frameLimit=1024*1024;
export const maxInlineImages=8;
const previewBudget=896*1024;
const unchanged=new WeakSet();
const bytes=value=>new TextEncoder().encode(JSON.stringify(value)).byteLength;
const dataLength=image=>image.data.length;

export function canPreview(file){
  return file.type.startsWith('image/')&&file.size<=16*1024*1024;
}

function readSmall(file){
  return new Promise((resolve,reject)=>{
    const reader=new FileReader();
    reader.onload=()=>resolve(String(reader.result));
    reader.onerror=reader.onabort=()=>reject(Error('image_read_failed'));
    reader.readAsDataURL(file);
  });
}

function preview(file,mimeType,data,original=false){
  if(!data)throw Error('image_encode_failed');
  const image={type:'image',mimeType,data};
  Object.defineProperty(image,'file',{value:file});
  if(original)unchanged.add(image);
  return image;
}

export async function encodeImage(file,budget=previewBudget){
  const small=file.size<=600*1024&&4*Math.ceil(file.size/3)<=budget;
  const url=small?await readSmall(file):URL.createObjectURL(file);
  const img=new Image();
  try{
    await new Promise((resolve,reject)=>{
      img.onload=resolve;
      img.onerror=()=>reject(Error('image_decode_failed'));
      img.src=url;
    });
    const w=img.naturalWidth,h=img.naturalHeight;
    if(!w||!h||w*h>48_000_000)throw Error('image_dimensions');
    let scale=Math.min(1,1600/Math.max(w,h));
    if(small&&scale===1)return preview(file,file.type,url.split(',')[1],true);

    // Re-encode from the original pixels, never from a previous JPEG. Use
    // the actual base64 length to converge even on detailed screenshots.
    const canvas=document.createElement('canvas');
    for(let pass=0;pass<5;pass++){
      canvas.width=Math.max(1,Math.round(w*scale));
      canvas.height=Math.max(1,Math.round(h*scale));
      const ctx=canvas.getContext('2d');
      ctx.fillStyle='#fff';
      ctx.fillRect(0,0,canvas.width,canvas.height);
      ctx.drawImage(img,0,0,canvas.width,canvas.height);
      const data=canvas.toDataURL('image/jpeg',pass===0?0.85:0.76).split(',')[1];
      if(!data)throw Error('image_encode_failed');
      if(data.length<=budget)return preview(file,'image/jpeg',data);
      scale*=Math.min(0.88,Math.sqrt(budget/data.length)*0.96);
    }
    throw Error('preview_too_large');
  }finally{
    if(!small)URL.revokeObjectURL(url);
  }
}

// Keep small images intact and divide the remaining space among the larger
// ones. Sort only the work list. The user's image order is unchanged.
export async function balancePreviews(images,current){
  let remaining=previewBudget;
  const files=[];
  for(const image of images){
    if(image.file)files.push(image);
    else remaining-=dataLength(image);
  }
  if(files.reduce((s,i)=>s+dataLength(i),0)<=remaining)return;
  files.sort((a,b)=>dataLength(a)-dataLength(b));
  for(let i=0;i<files.length;i++){
    if(!current())return;
    const image=files[i],budget=Math.floor(remaining/(files.length-i));
    if(dataLength(image)<=budget){remaining-=dataLength(image);continue;}
    // If conversion fails the sender can still reference the uploaded file.
    if(budget<4096)continue;
    const resized=await encodeImage(image.file,budget).catch(()=>null);
    if(!current())return;
    if(resized){
      Object.assign(image,resized);
      unchanged.delete(image);
      remaining-=dataLength(image);
    }
  }
}

export const fileProof=({path,size,sha256,sessionId})=>({path,size,sha256,uploadId:sessionId});

// Both SSHME preparation and the final send must include exactly the same
// originals and image blocks. Reserve room for binding and request metadata.
// An image without an uploaded original (a restored pending send) is never
// silently omitted. The final frame check retains the draft if necessary.
export function messageParts(text,images,uploads,inline){
  if(!inline||!images?.length)return {images:[],files:uploads};
  const byFile=new Set(uploads.map(u=>u.file).filter(Boolean));
  const selected=new Set(images);
  let spare=frameLimit-4096-bytes({request:text,manifest:uploadManifest(uploads),
    files:uploads.map(fileProof),images});
  if(spare<0){
    for(const image of [...images].sort((a,b)=>dataLength(b)-dataLength(a))){
      if(!byFile.has(image.file))continue;
      selected.delete(image);
      spare+=bytes(image);
      if(spare>=0)break;
    }
  }
  const originals=new Set([...selected].filter(i=>unchanged.has(i)).map(i=>i.file));
  return {images:images.filter(i=>selected.has(i)),files:uploads.filter(u=>!originals.has(u.file))};
}
