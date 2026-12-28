import {it,expect,vi} from 'vitest';
import {forgeRequest} from '../scripts/lib/supervisor-forge.mjs';

it('admits only the local manager and an enrolled repository for a live main and CI check',async()=>{
 const request={action:'forge',commit:'c'.repeat(40),tree:'a'.repeat(40)};
 const site={supervisorUid:10,repo:'/fixture',forge:'https://fixture.invalid/owner/PI-COFFEEV2'};
 const read=vi.fn(async()=>({main:request.commit,tree:request.tree,required:['unit'],ciState:'success',token:'never'}));
 const dispatch=forgeRequest(site,read);
 for(const bad of [{...request,repo:'/other'},{...request,tree:'subject'},{...request,forge:'other'}])
  expect((await dispatch(10,bad)).ok).toBe(false);
 expect((await dispatch(11,request)).ok).toBe(false);
 expect(read).not.toHaveBeenCalled();
 expect(await dispatch(10,request)).toEqual({ok:true,main:request.commit,tree:request.tree,
   required:['unit'],ciState:'success'});
 expect(read).toHaveBeenCalledWith(site.repo,{commit:request.commit,tree:request.tree},site.forge);
 read.mockResolvedValueOnce({main:'d'.repeat(40),tree:request.tree,required:[],ciState:'success',token:'never'});
 expect((await dispatch(10,request)).ok).toBe(false);
});
