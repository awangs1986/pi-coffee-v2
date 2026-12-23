interface FileLink {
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
    const checkoutPath=kind==='branch'&&refs.has(ref)?path.join('/'):undefined;
    return {url:url.href,checkoutPath};
  }catch{return undefined;}
}

/** Normalize only scoped file links. No network I/O or credential access. */
export async function resolveGiteaWorkLinks(
  text:string,repoUrl:string,refs:ReadonlySet<string>,isCheckoutFile:(path:string)=>Promise<boolean>,
):Promise<string> {
  let repo:URL;
  try{repo=new URL(repoUrl);}catch{return text;}
  if(!['http:','https:'].includes(repo.protocol)||repo.username||repo.password||repo.search||repo.hash)return text;

  const links=new Map<string,FileLink>();
  const rewritten=text.replace(httpLink,match=>{
    const raw=match.replace(/[.,;!?，。；！？]+$/u,'');
    let link=links.get(raw);
    if(!link&&links.size<6){
      link=fileLink(raw,repo,refs);
      if(link)links.set(raw,link);
    }
    return link?link.url+match.slice(raw.length):match;
  });
  if(!links.size)return text;

  const local=new Map<string,string>();
  for(const {url,checkoutPath} of links.values()){
    if(checkoutPath&&await isCheckoutFile(checkoutPath))local.set(url,'./'+checkoutPath);
  }
  const lines=[...local].map(([url,path])=>url+' → '+JSON.stringify(path));
  if(lines.length)lines.push('读取以上链接时优先使用当前工作区文件。工作区是本地检出，不能代表远端最新内容。');
  lines.push('如果要读取其他引用、远端最新版，或文件不在当前工作区，请通过这个仓库已配置的 Git origin 和账号授权读取。');
  return rewritten+'\n\n[PI Coffee 仓库链接]\n'+lines.join('\n');
}
