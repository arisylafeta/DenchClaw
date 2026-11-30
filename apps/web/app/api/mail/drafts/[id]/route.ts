import { ALLOWED_EMAILS, currentUser } from '@/lib/auth';
import { deletableDrafts, deleteMailDraft, readMailDraft } from '@/lib/crm-postgres/mail';
import { DraftActionError, editDraft, editableCopy, sameVersion } from '@/lib/mail-draft-actions';
export const dynamic = 'force-dynamic';
type Context = {params: Promise<{id:string}>};

async function withCopy(draft: NonNullable<Awaited<ReturnType<typeof readMailDraft>>>) {
 return {...draft, editable: await editableCopy(draft)};
}
export async function GET(_req: Request, context: Context) {
 const user = await currentUser();
 if (!user) return Response.json({error:'Unauthorized'},{status:401});
 const {id} = await context.params;
 const draft = await readMailDraft(id,user.id);
 if (!draft) return Response.json({error:'Not found'},{status:404});
 const canDelete = (await deletableDrafts([id],user.id,ALLOWED_EMAILS.has(user.email.toLowerCase()))).has(id);
 return Response.json({...(await withCopy(draft)), can_delete: canDelete});
}
/** Edits the recipients, subject and/or main copy of an unsent draft. `updated_at` is the version the editor saw: a newer one wins. */
export async function PATCH(req: Request, context: Context) {
 const user = await currentUser();
 if (!user) return Response.json({error:'Unauthorized'},{status:401});
 const {id} = await context.params;
 const body = await req.json().catch(() => null) as {subject?: unknown; body?: unknown; to?: unknown; cc?: unknown; bcc?: unknown; updated_at?: unknown} | null;
 if (!body || (body.subject !== undefined && typeof body.subject !== 'string') || (body.body !== undefined && typeof body.body !== 'string') || [body.to,body.cc,body.bcc].some((v) => v !== undefined && !(Array.isArray(v) && v.every((a) => typeof a === 'string'))) || typeof body.updated_at !== 'string') {
  return Response.json({error:'subject, body and updated_at are required in the right shape'},{status:400});
 }
 if (typeof body.subject === 'string' && (!body.subject.trim() || body.subject.length > 300)) return Response.json({error:'The subject must be 1 to 300 characters.'},{status:400});
 const current = await readMailDraft(id,user.id);
 if (!current) return Response.json({error:'Not found'},{status:404});
 if (!sameVersion(current.updated_at,body.updated_at)) return Response.json({error:'This draft changed since you opened it. Reload to see the latest.'},{status:409});
 try {
  await editDraft(current,{subject: body.subject as string | undefined, body: body.body as string | undefined, to: body.to as string[] | undefined, cc: body.cc as string[] | undefined, bcc: body.bcc as string[] | undefined});
  const updated = await readMailDraft(id,user.id);
  return updated ? Response.json(await withCopy(updated)) : Response.json({error:'Not found'},{status:404});
 } catch (error) {
  if (error instanceof DraftActionError) return Response.json({error: error.message},{status: error.status});
  throw error;
 }
}
/** Deletes an unsent draft. The draft's own mailbox owner or an admin only; shared, frozen, campaign and sent mail stay. */
export async function DELETE(_req: Request, context: Context) {
 const user = await currentUser();
 if (!user) return Response.json({error:'Unauthorized'},{status:401});
 const {id} = await context.params;
 let result: Awaited<ReturnType<typeof deleteMailDraft>>;
 try { result = await deleteMailDraft(id,user.id,ALLOWED_EMAILS.has(user.email.toLowerCase())); }
 catch (error) {
  console.error(`[mail] deleting draft ${id} failed`, error);
  return Response.json({error:'Could not delete the draft. It may be sending right now; reload and try again.'},{status:409});
 }
 if (result === 'missing') return Response.json({error:'Not found'},{status:404});
 if (result === 'not_draft') return Response.json({error:'Only an unsent draft can be deleted. This one was sent, is sending or belongs to a campaign.'},{status:409});
 if (result === 'relay') return Response.json({error:'This draft belongs to a Relay item. Skip or change it in Relay.'},{status:409});
 if (result === 'forbidden') return Response.json({error:'Only the draft owner or an admin can delete this draft.'},{status:403});
 console.info(`[mail] draft ${id} deleted by ${user.email}`);
 return Response.json({ok:true});
}
