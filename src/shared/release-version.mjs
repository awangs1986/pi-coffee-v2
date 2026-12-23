// Read legacy hundredths from historical manifests. V2 publishes stable SemVer.
const legacy=/^(0|[1-9]\d{0,6})\.\d{2}$/;
const stable=/^(0|[1-9]\d{0,6})(?:\.(?:0|[1-9]\d{0,6})){2}$/;

export function releaseVersion(value){
 return typeof value==='string'&&(legacy.test(value)||stable.test(value))?value:'unknown';
}

export function versionHundredths(value){
 if(typeof value!=='string'||!legacy.test(value))throw Error('Invalid legacy release version');
 const [major,fraction]=value.split('.');
 return Number(major)*100+Number(fraction);
}

export function npmReleaseVersion(value){
 if(typeof value==='string'&&stable.test(value))return value;
 versionHundredths(value);
 const [major,fraction]=value.split('.');
 return major+'.'+Number(fraction)+'.0';
}

export function nextReleaseVersion(value,kind='patch'){
 if(kind==='v2'&&(value==='1.39'||value==='2.00'))return '2.0.0';
 if(releaseVersion(value)==='unknown')throw Error('Invalid release version');
 if(legacy.test(value)){
  if(!['small','large'].includes(kind)||versionHundredths(value)>=200)throw Error('Use v2 to migrate to 2.0.0');
  const ticks=versionHundredths(value)+(kind==='small'?1:10);
  if(ticks>=200)throw Error('Use v2 to migrate to 2.0.0');
  return Math.floor(ticks/100)+'.'+String(ticks%100).padStart(2,'0');
 }
 const parts=value.split('.').map(Number);
 const index={major:0,minor:1,large:1,patch:2,small:2}[kind];
 if(!Number.isInteger(index))throw Error('Choose patch, minor or major');
 parts[index]++;
 parts.fill(0,index+1);
 const next=parts.join('.');
 if(!stable.test(next))throw Error('Release version limit exceeded');
 return next;
}
