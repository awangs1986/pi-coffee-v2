// Cua returns PNG window pixels. Its zoom tool pads the rectangle and can
// rescale it. Keep the native pixel grid, strip all metadata, and transfer
// only the requested rectangle. The caller binds clicks to the source frame.
import {crc32,inflateSync,deflateSync} from 'node:zlib';

const signature=Buffer.from('89504e470d0a1a0a','hex');
const valid=ok=>{if(!ok)throw Error('invalid_image');};
function chunk(type,data){
  const buf=Buffer.alloc(12+data.length);
  buf.writeUInt32BE(data.length);
  buf.write(type,4,4,'ascii');
  data.copy(buf,8);
  buf.writeUInt32BE(crc32(buf.subarray(4,-4)),buf.length-4);
  return buf;
}
function paeth(a,b,c){
  const p=a+b-c,x=Math.abs(p-a),y=Math.abs(p-b),z=Math.abs(p-c);
  return x<=y&&x<=z?a:y<=z?b:c;
}
export function requireRegion(region,w=32768,h=32768){
  const {x,y,width,height}=region??{};
  if(![x,y,width,height].every(Number.isSafeInteger)||x<0||y<0||width<1||height<1||
    x+width>w||y+height>h||width*height>320000||Object.keys(region).length!==4)throw Error('invalid_region');
}
export function cropPng(image,region,metadata={}){
  valid(image?.mimeType==='image/png'&&typeof image.data==='string'&&image.data.length<=64*1024*1024);
  const source=Buffer.from(image.data,'base64');
  valid(source.subarray(0,8).equals(signature));
  let head,end=false,alpha;
  const blocks=[];
  for(let off=8;off<source.length;){
    valid(off+12<=source.length);
    const size=source.readUInt32BE(off),next=off+12+size;
    valid(next<=source.length&&crc32(source.subarray(off+4,next-4))===source.readUInt32BE(next-4));
    const name=source.toString('latin1',off+4,off+8);
    const payload=source.subarray(off+8,next-4);
    if(name==='IHDR'){
      valid(!head&&off===8&&size===13);
      head=Buffer.from(payload);
    }else if(name==='IDAT'){
      valid(head&&blocks.length<32768);
      blocks.push(payload);
    }else if(name==='IEND'){
      valid(size===0&&next===source.length);
      end=true;
    }else if(name==='tRNS'){
      valid(head&&!alpha&&!blocks.length&&(head[9]===0&&size===2||head[9]===2&&size===6));
      alpha=payload;
    }else{
      valid(name==='PLTE'||/^[a-z][A-Za-z]{3}$/.test(name)&&name!=='acTL');
    }
    off=next;
  }
  valid(end&&head&&blocks.length);
  const w=head.readUInt32BE(0),h=head.readUInt32BE(4);
  const bpp=({0:1,2:3,4:2,6:4})[head[9]];
  valid(w&&h&&w<=32768&&h<=32768&&w*h<=33554432&&bpp&&head[8]===8&&
    head[10]===0&&head[11]===0&&head[12]===0);
  // Metadata belongs to this exact Cua frame. A WGC fallback has its own grid.
  const {screenshot_width:sw,screenshot_height:sh,screenshot_scale:scale}=metadata;
  valid((sw===undefined||sw===w)&&(sh===undefined||sh===h)&&
    (scale===undefined||Number.isFinite(scale)&&scale>0));
  requireRegion(region,w,h);
  const {x,y,width,height}=region;
  const stride=1+w*bpp,rowBytes=width*bpp;
  let raw;
  try{raw=inflateSync(Buffer.concat(blocks),{maxOutputLength:stride*h});}
  catch{throw Error('invalid_image');}
  valid(raw.length===stride*h);
  const cropped=Buffer.alloc((rowBytes+1)*height);
  // Filter predictors can cross the crop boundary. Reconstruct all rows
  // above it and all columns to its left before copying the output.
  for(let line=0;line<h;line++){
    const offset=line*stride,kind=raw[offset];
    valid(kind<=4);
    if(line>=y+height)continue;
    if(kind!==0){
      for(let i=0;i<(x+width)*bpp;i++){
        const k=offset+1+i;
        const a=i<bpp?0:raw[k-bpp],b=!line?0:raw[k-stride];
        const c=!line||i<bpp?0:raw[k-stride-bpp];
        raw[k]+=kind===1?a:kind===2?b:kind===3?(a+b)>>1:paeth(a,b,c);
      }
    }
    if(line>=y){
      const start=offset+1+x*bpp;
      raw.copy(cropped,1+(line-y)*(rowBytes+1),start,start+rowBytes);
    }
  }
  head.writeUInt32BE(width,0);
  head.writeUInt32BE(height,4);
  const png=Buffer.concat([signature,chunk('IHDR',head),...(alpha?[chunk('tRNS',alpha)]:[]),
    chunk('IDAT',deflateSync(cropped)),chunk('IEND',Buffer.alloc(0))]);
  return {data:png.toString('base64'),mimeType:'image/png',width,height};
}
