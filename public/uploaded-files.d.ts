export function formatBytes(n:number):string;
export function uploadManifest(files:readonly {path:string;size:number}[]):string;
export function splitUploadedFilesText(rawText:string,downloadUrl?:(path:string)=>string|undefined):{
  text:string;
  files:{name:string;path:string;uploadPath:string;sizeText:string;href:string|undefined}[];
};
