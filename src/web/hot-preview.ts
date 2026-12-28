/** A hot preview is a disposable, read-only reply. Never forward arbitrary
 * upstream JSON, embedded actions, content tokens or a claimed login. */
const maximum = 64 * 1024;

export function previewRequest(target: URL) {
  const params = target.searchParams;
  const mode = params.get('displayMode');
  if (params.size !== 2 || params.get('projection') !== '1' ||
      (mode !== 'compact' && mode !== 'detailed')) return;
  try {
    const id = decodeURIComponent(target.pathname.split('/')[3]);
    if (!id || id.length > 256 || /[\/\\\x00]/.test(id)) return;
    return {id,mode};
  } catch { return; }
}

async function boundedPage(response: Response) {
  if (Number(response.headers.get('content-length')) > maximum) {
    await response.body?.cancel();
    return;
  }
  const reader = response.body?.getReader();
  if (!reader) return;
  try {
    const decoder = new TextDecoder('utf-8',{fatal:true});
    let text='', size=0;
    for (;;) {
      const {done,value}=await reader.read();
      if (done) return JSON.parse(text + decoder.decode());
      size += value.byteLength;
      if (size > maximum) break;
      text += decoder.decode(value,{stream:true});
    }
  } catch { /* A missing or damaged preview leaves ordinary sync in charge. */ }
  finally { await reader.cancel().catch(()=>{});reader.releaseLock(); }
}

export async function hotPreviewResponse(response:Response, request:{id:string;mode:string}, userScope:string|null) {
  const miss = {hit:false,userScope};
  const page = await boundedPage(response);
  if (page?.hit !== true || page.conversationId !== request.id || page.displayMode !== request.mode ||
      page.coverage !== 'preview' || page.projection !== 1 || typeof page.truncated !== 'boolean' ||
      typeof page.viewKey !== 'string' || !/^[a-f0-9]{64}$/.test(page.viewKey) ||
      !['index','recent','legacy'].includes(page.source) || !Array.isArray(page.entries) ||
      !page.entries.length || page.entries.length > 40) return miss;
  const entries = [];
  for (const entry of page.entries) {
    if ((entry?.kind !== 'user' && entry?.kind !== 'assistant') || typeof entry.text !== 'string') return miss;
    entries.push({kind:entry.kind,text:entry.text});
  }
  const hint = page.indexHint;
  const indexHint = page.source==='index' && typeof hint?.bindingEpoch==='string' &&
      hint.bindingEpoch.length>0 && hint.bindingEpoch.length<=1024 && typeof hint.headRevision==='string' &&
      /^(0|[1-9][0-9]{0,19})$/.test(hint.headRevision) && BigInt(hint.headRevision) <= 18446744073709551615n ?
    {bindingEpoch:hint.bindingEpoch,headRevision:hint.headRevision} : undefined;
  const body = {hit:true,conversationId:request.id,displayMode:request.mode,projection:1,
    coverage:'preview',source:page.source,viewKey:page.viewKey,truncated:page.truncated,entries,indexHint,userScope};
  return Buffer.byteLength(JSON.stringify(body)) <= maximum ? body : miss;
}
