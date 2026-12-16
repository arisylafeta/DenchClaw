import "server-only";
import type { QueryResultRow } from "pg";
import { queryPg } from "./postgres";

/**
 * One person, one record: the addresses Relay knows belong to one person (relay_person_address, written by the scan's
 * relay_people.py when someone says so in their own email, or by Alex), and the open "same person?" questions
 * (relay_person_suggestion). The waiting list, the desk and the leak guard read a person through here, not an address.
 */

export type PersonAddress = { address: string; how: "stated" | "alex"; evidence: string | null };

const lower = (a: string | null | undefined) => (a ?? "").trim().toLowerCase();

/** Before migration 137 is applied the tables are missing: then nobody is linked. */
async function read<T extends QueryResultRow>(sql: string, values: unknown[]): Promise<T[]> {
  try {
    return await queryPg<T>(sql, values);
  } catch (error) {
    if ((error as { code?: string }).code === "42P01") return [];
    throw error;
  }
}

/** Each linked address among these, to its person's key. Addresses nobody linked are left out. */
export async function personKeys(ownerId: string, addresses: string[]): Promise<Map<string, string>> {
  const wanted = [...new Set(addresses.map(lower).filter(Boolean))];
  if (!wanted.length) return new Map();
  const rows = await read<{ address: string; person_key: string }>(
    "select address, person_key from relay_person_address where owner_id = $1::uuid and address = any($2)", [ownerId, wanted]);
  return new Map(rows.map((r) => [r.address, r.person_key]));
}

/** The person's other addresses, with why each is theirs. Empty when the address is linked to nobody. */
export async function otherAddresses(ownerId: string, address: string | null | undefined): Promise<PersonAddress[]> {
  const a = lower(address);
  if (!a) return [];
  return read<PersonAddress>(
    `select o.address, o.how, o.evidence from relay_person_address p join relay_person_address o on o.owner_id = p.owner_id and o.person_key = p.person_key
      where p.owner_id = $1::uuid and p.address = $2 and o.address <> $2 order by o.created_at`, [ownerId, a]);
}

/** The address and the person's others, lower-case: what "this person" means in a query. */
export async function addressesOf(ownerId: string, address: string | null | undefined): Promise<string[]> {
  const a = lower(address);
  return a ? [a, ...(await otherAddresses(ownerId, a)).map((o) => o.address)] : [];
}
