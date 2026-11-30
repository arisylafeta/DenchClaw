import { beforeEach, expect, it, vi } from 'vitest';
const { currentUser, listMailDrafts, readMailDraft, editDraft, deletableDrafts, deleteMailDraft } = vi.hoisted(() => ({currentUser:vi.fn(),listMailDrafts:vi.fn(),readMailDraft:vi.fn(),editDraft:vi.fn(),deletableDrafts:vi.fn(),deleteMailDraft:vi.fn()}));
vi.mock('@/lib/auth',()=>({currentUser,ALLOWED_EMAILS:new Set(['alex@rebattery.io'])}));
vi.mock('@/lib/crm-postgres/mail',()=>({listMailDrafts,readMailDraft,deletableDrafts,deleteMailDraft}));
vi.mock('@/lib/mail-draft-actions',()=>({editableCopy:async()=>({main:'copy',signature:null}),editDraft,sameVersion:(a:string|Date,b:string|Date)=>new Date(a).getTime()===new Date(b).getTime(),DraftActionError:class extends Error{}}));
import { GET as list } from './route';
import { DELETE as remove, GET as read, PATCH as patch } from './[id]/route';
beforeEach(()=>{vi.resetAllMocks(); deletableDrafts.mockResolvedValue(new Set());});
it('rejects unauthenticated list and read before querying',async()=>{
 currentUser.mockResolvedValue(null);
 expect((await list(new Request('http://localhost/api/mail/drafts'))).status).toBe(401);
 expect((await read(new Request('http://localhost/x'),{params:Promise.resolve({id:'d1'})})).status).toBe(401);
 expect(listMailDrafts).not.toHaveBeenCalled(); expect(readMailDraft).not.toHaveBeenCalled();
});
it('scopes both reads to the signed-in user',async()=>{
 currentUser.mockResolvedValue({id:'u1',email:'sean@rebattery.io'}); listMailDrafts.mockResolvedValue([]); readMailDraft.mockResolvedValue({id:'d1'});
 expect(await (await list(new Request('http://localhost/api/mail/drafts?limit=5'))).json()).toEqual({items:[]});
 expect(listMailDrafts).toHaveBeenCalledWith('u1',5,{});
 await list(new Request('http://localhost/api/mail/drafts?q=ioniq&identity=ari&to=a@example.test&mailboxOwnerId=other'));
 expect(listMailDrafts).toHaveBeenLastCalledWith('u1',50,{q:'ioniq',identity:'ari',to:'a@example.test'});
 expect(await (await read(new Request('http://localhost/x'),{params:Promise.resolve({id:'d1'})})).json()).toEqual({id:'d1',editable:{main:'copy',signature:null},can_delete:false});
 expect(readMailDraft).toHaveBeenCalledWith('d1','u1');
});
it('passes a replaced To list through to the edit',async()=>{
 currentUser.mockResolvedValue({id:'u1'}); readMailDraft.mockResolvedValue({id:'d1',updated_at:new Date('2026-10-26T12:08:17.871Z')}); editDraft.mockClear();
 const res = await patch(new Request('http://x',{method:'PATCH',body:JSON.stringify({to:['matt@x.co'],updated_at:'2026-10-26T12:08:17.871Z'})}),{params:Promise.resolve({id:'d1'})});
 expect(res.status).toBe(200); expect(editDraft).toHaveBeenCalledWith(expect.objectContaining({id:'d1'}),expect.objectContaining({to:['matt@x.co']}));
 const bad = await patch(new Request('http://x',{method:'PATCH',body:JSON.stringify({to:'matt@x.co',updated_at:'2026-10-26T12:08:17.871Z'})}),{params:Promise.resolve({id:'d1'})});
 expect(bad.status).toBe(400);
});
it('returns 404 for a missing or foreign draft',async()=>{
 currentUser.mockResolvedValue({id:'u1'}); readMailDraft.mockResolvedValue(null);
 expect((await read(new Request('http://localhost/x'),{params:Promise.resolve({id:'nope'})})).status).toBe(404);
});
it('saves an edit when the database returns a Date and the browser echoes the ISO string',async()=>{
 currentUser.mockResolvedValue({id:'u1'}); readMailDraft.mockResolvedValue({id:'d1',updated_at:new Date('2026-10-26T12:08:17.871Z')});
 const res = await patch(new Request('http://x',{method:'PATCH',body:JSON.stringify({subject:'New',updated_at:'2026-10-26T12:08:17.871Z'})}),{params:Promise.resolve({id:'d1'})});
 expect(res.status).toBe(200); expect(editDraft).toHaveBeenCalledWith(expect.objectContaining({id:'d1'}),expect.objectContaining({subject:'New',body:undefined}));
 const stale = await patch(new Request('http://x',{method:'PATCH',body:JSON.stringify({subject:'New',updated_at:'2026-10-26T12:00:00.000Z'})}),{params:Promise.resolve({id:'d1'})});
 expect(stale.status).toBe(409);
});
it('marks which listed drafts the user may delete',async()=>{
 currentUser.mockResolvedValue({id:'u1',email:'Alex@rebattery.io'}); listMailDrafts.mockResolvedValue([{id:'d1'},{id:'d2'}]); deletableDrafts.mockResolvedValue(new Set(['d2']));
 expect(await (await list(new Request('http://localhost/api/mail/drafts'))).json()).toEqual({items:[{id:'d1',can_delete:false},{id:'d2',can_delete:true}]});
 expect(deletableDrafts).toHaveBeenCalledWith(['d1','d2'],'u1',true);
});
it('deletes a draft and maps every refusal to a clear status',async()=>{
 const del = () => remove(new Request('http://x',{method:'DELETE'}),{params:Promise.resolve({id:'d1'})});
 currentUser.mockResolvedValue(null);
 expect((await del()).status).toBe(401); expect(deleteMailDraft).not.toHaveBeenCalled();
 currentUser.mockResolvedValue({id:'u1',email:'sean@rebattery.io'});
 for (const [result,status] of [['ok',200],['missing',404],['not_draft',409],['relay',409],['forbidden',403]] as const) { deleteMailDraft.mockResolvedValueOnce(result); expect((await del()).status).toBe(status); }
 expect(deleteMailDraft).toHaveBeenCalledWith('d1','u1',false);
 deleteMailDraft.mockRejectedValueOnce(new Error('deadlock detected'));
 const failed = await del(); expect(failed.status).toBe(409); expect((await failed.json()).error).toMatch(/reload/);
});
