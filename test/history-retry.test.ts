// @vitest-environment jsdom
import {afterEach,expect,it,vi} from 'vitest';
import {recentHistoryPanel} from '../public/recent-history.js';

afterEach(()=>{document.body.replaceChildren();vi.useRealTimers();});
const busy=()=>Response.json({error:'history_read_busy',pressure:'queue_timeout',retryAfterMs:1000},{status:503});
it('retains the earlier page through bounded pressure retries, then offers the same cursor manually',async()=>{
  vi.useFakeTimers();
  const attempts:string[]=[];
  let reply='first';
  const panel=recentHistoryPanel({id:'a',mode:'compact',cursor:'one',isCurrent:()=>true,
    fetcher:async(url:string,init:RequestInit)=>{
      expect(init.method??'GET').toBe('GET');
      attempts.push(new URL(url,location.href).searchParams.get('cursor')!);
      if(reply==='busy')return busy();
      return Response.json({entries:[{text:reply}],olderCursor:'two'});
    },renderEntry:(entry:{text:string})=>document.createTextNode(entry.text)});
  document.body.append(panel);
  const older=panel.querySelector('button')!;
  older.click();await vi.advanceTimersByTimeAsync(20);
  reply='busy';older.click();await vi.advanceTimersByTimeAsync(100);
  expect(panel.textContent).toContain('排队');
  expect(panel.textContent).toContain('first');
  await vi.advanceTimersByTimeAsync(15000);
  expect(attempts).toEqual(['one','two','two','two']);
  expect(panel.textContent).toContain('重试');
  expect(older.disabled).toBe(false);
  reply='second';older.click();await vi.advanceTimersByTimeAsync(20);
  expect(panel.textContent).toContain('second');
  expect(attempts.at(-1)).toBe('two');
});
it('does not retry an expired cursor or follow a delayed retry into another selection',async()=>{
  vi.useFakeTimers();
  let current=true;
  const fetcher=vi.fn().mockResolvedValueOnce(Response.json({error:'history_page_expired'},{status:409}))
    .mockImplementation(async()=>busy());
  const panel=recentHistoryPanel({id:'a',mode:'compact',cursor:'one',isCurrent:()=>current,fetcher,renderEntry:()=>document.createElement('p')});
  document.body.append(panel);
  const older=panel.querySelector('button')!;
  older.click();await vi.advanceTimersByTimeAsync(10000);
  expect(fetcher).toHaveBeenCalledTimes(1);expect(panel.textContent).toContain('已过期');
  older.click();await vi.advanceTimersByTimeAsync(100);current=false;
  await vi.advanceTimersByTimeAsync(10000);
  expect(fetcher).toHaveBeenCalledTimes(2);
});
