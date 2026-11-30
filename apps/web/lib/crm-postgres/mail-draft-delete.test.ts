import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
vi.hoisted(() => { if (process.env.MAIL_SHARING_TEST_DATABASE_URL) process.env.DATABASE_URL = process.env.MAIL_SHARING_TEST_DATABASE_URL; });
import { pgPool, queryPg } from '../postgres';
import { deletableDrafts, deleteMailDraft } from './mail';

const enabled = !!process.env.MAIL_SHARING_TEST_DATABASE_URL;
const prefix = `deldraft_${Date.now()}`;
let alex: string, sean: string;
const exists = async (id: string) => (await queryPg('select 1 from mail_message where id = $1', [id])).length === 1;

describe.skipIf(!enabled)('deleting a mail draft', () => {
  beforeAll(async () => {
    for (const key of ['alex', 'supply']) await queryPg(`insert into mail_identity(key,address,display_name,gmail_account) values($1,$2,$1,'alex@rebattery.io') on conflict(key) do nothing`, [key, `${key}@rebattery.io`]);
    for (const email of ['alex@rebattery.io', 'sean@rebattery.io']) await queryPg(`insert into crm_users(email,display_name,password_hash) values($1,$1,'fixture-only') on conflict(email) do nothing`, [email]);
    alex = (await queryPg<{ id: string }>(`select id from crm_users where email='alex@rebattery.io'`))[0].id;
    sean = (await queryPg<{ id: string }>(`select id from crm_users where email='sean@rebattery.io'`))[0].id;
    const insert = (id: string, owner: string | null, state: string, labels = '{}') => queryPg(
      `insert into mail_message(id,identity_key,mailbox_owner_id,direction,transport,purpose,state,from_email,to_emails,labels,crm_visible,body_text)
       values($1,'supply',$2,'outbound','gmail','personal',$3,'supply@rebattery.io',array['buyer@example.test'],$4::text[],true,'body')`, [id, owner, state, labels]);
    await insert(`${prefix}_own`, alex, 'draft');
    await insert(`${prefix}_shared`, null, 'draft', '{shared}');
    await insert(`${prefix}_sent`, alex, 'accepted');
    await insert(`${prefix}_relay`, alex, 'draft');
    await queryPg(`insert into relay_item(id,owner_id,gmail_thread_id,tab) values($1,$2,$1,'action')`, [`${prefix}_item`, alex]);
    await queryPg(`insert into relay_draft(item_id,role,mail_message_id) values($1,'primary',$2)`, [`${prefix}_item`, `${prefix}_relay`]);
    await queryPg(`insert into mail_message_link(id,message_id,cta_key,destination_url) values($1||'_link',$1,'listing','https://example.test/l')`, [`${prefix}_own`]);
  });
  afterAll(async () => {
    await queryPg('delete from relay_item where id like $1', [`${prefix}%`]);
    await queryPg('delete from mail_message_link where message_id like $1', [`${prefix}%`]);
    await queryPg('delete from mail_message where id like $1', [`${prefix}%`]);
    await pgPool.end();
  });

  it('refuses sent mail and drafts the user cannot see or does not own', async () => {
    expect(await deleteMailDraft(`${prefix}_sent`, alex, true)).toBe('not_draft');
    expect(await deleteMailDraft(`${prefix}_own`, sean, false)).toBe('forbidden');
    expect(await deleteMailDraft(`${prefix}_shared`, sean, false)).toBe('forbidden');
    expect(await deleteMailDraft(`${prefix}_nothing`, alex, true)).toBe('missing');
    expect(await exists(`${prefix}_shared`)).toBe(true);
  });

  it('leaves a Relay draft to Relay, and says which drafts each user may delete', async () => {
    expect(await deleteMailDraft(`${prefix}_relay`, alex, true)).toBe('relay');
    expect(await exists(`${prefix}_relay`)).toBe(true);
    const ids = ['own', 'shared', 'sent', 'relay'].map((key) => `${prefix}_${key}`);
    expect([...await deletableDrafts(ids, alex, false)]).toEqual([`${prefix}_own`]);
    expect([...await deletableDrafts(ids, alex, true)].sort()).toEqual([`${prefix}_own`, `${prefix}_shared`].sort());
    expect([...await deletableDrafts(ids, sean, false)]).toEqual([]);
  });

  it("deletes the owner's draft with its links, and a shared draft for an admin", async () => {
    expect(await deleteMailDraft(`${prefix}_own`, alex, false)).toBe('ok');
    expect(await exists(`${prefix}_own`)).toBe(false);
    expect(await queryPg('select 1 from mail_message_link where message_id = $1', [`${prefix}_own`])).toEqual([]);
    expect(await deleteMailDraft(`${prefix}_shared`, alex, true)).toBe('ok');
    expect(await exists(`${prefix}_shared`)).toBe(false);
    expect(await exists(`${prefix}_sent`)).toBe(true);
  });
});
