export interface FileLink {
  url: string;
  checkoutPath?: string;
}

const httpLink = /https?:\/\/[^\s<>"'`\[\])]+/gi;
const safeSegment = (value:string) => Boolean(value && value!=='.' && value!=='..' && !/[\/\\\x00-\x1f\x7f]/.test(value));

function fileLink(raw:string,repo:URL,refs:ReadonlySet<string>):FileLink|undefined {
  if(raw.length>2048)return;
  try {
    const url=new URL(raw);
    if(url.username||url.password||url.search)return;
    const prefix=repo.pathname.replace(/\/$/,'').replace(/\.git$/,'')+'/';
    if(!url.pathname.startsWith(prefix))return;
    const [route,kind,encodedRef,...encodedPath]=url.pathname.slice(prefix.length).split('/');
    if(!['src','raw'].includes(route)||!['branch','tag','commit'].includes(kind)||!encodedRef||!encodedPath.length)return;
    const ref=decodeURIComponent(encodedRef),path=encodedPath.map(decodeURIComponent);
    if(!ref.split('/').every(safeSegment)||!path.every(safeSegment))return;
    if(url.origin!==repo.origin){
      // Explicit alternate ports stay distinct. A portless link to this exact
      // bound repository can use its configured origin, never the reverse.
      const authority=/^https?:\/\/([^/?#]+)/i.exec(raw)?.[1];
      if(url.protocol!==repo.protocol||url.hostname!==repo.hostname||!repo.port||
        authority?.toLowerCase()!==url.hostname.toLowerCase())return;
      url.port=repo.port;
    }
    if(path.some(part=>part.toLowerCase()==='.git'))return;
    const checkoutPath=kind==='branch'&&refs.has(ref)?path.join('/'):undefined;
    return {url:url.href,checkoutPath};
  }catch{return undefined;}
}

/** Normalize only scoped file links. No network I/O or credential access. */
export async function resolveGiteaWorkLinks(
  text:string,repoUrl:string,refs:ReadonlySet<string>,isCheckoutFile:(path:string)=>Promise<boolean>,
):Promise<FileLink[]> {
  let repo:URL;
  try{repo=new URL(repoUrl);}catch{return [];}
  if(!['http:','https:'].includes(repo.protocol)||repo.username||repo.password||repo.search||repo.hash)return [];

  const links=new Map<string,FileLink>();
  for(const [match] of text.matchAll(httpLink)){
    const raw=match.replace(/[.,;!?，。；！？]+$/u,'');
    let link=links.get(raw);
    if(!link&&links.size<6){
      link=fileLink(raw,repo,refs);
      if(link)links.set(raw,link);
    }
  }
  const files:FileLink[]=[];
  for(const {url,checkoutPath} of links.values()){
    const local=checkoutPath&&await isCheckoutFile(checkoutPath);
    files.push(local?{url,checkoutPath:'./'+checkoutPath}:{url});
  }
  return files;
}
