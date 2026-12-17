import { randomUUID } from "node:crypto";
import type { PgTransaction } from "../postgres";

/** What a request says about the whole ask. Anything left out the database fills from line 1. */
export type DemandRequestHeader = {
  /** stated (the buyer told us), researched (evidence_url needed) or inferred (evidence_quote holds the reasoning). */
  basis?: "stated" | "researched" | "inferred";
  channel?: string; channel_detail?: string; evidence_url?: string | null; evidence_quote?: string | null;
  total_quantity?: string | null; batch_rule?: string | null; price_rule?: string | null; conditions?: string | null;
  owner?: string | null; follows_request_id?: string | null;
  /** A second import of the same key returns the first request and adds nothing. */
  source_key?: string | null;
};

/** A line: the crm_bulk_demand columns (buyer, wants, kind, volume, spec ...), plus the v2 fields. */
export type DemandRequestLine = Record<string, unknown> & {
  v2?: { qty_min?: number; qty_max?: number; qty_unit?: string; qty_source?: "buyer" | "us"; catalogue_id?: string;
    product_family?: string; generation?: string; powertrain?: string; unit_kwh?: number; part_lot_ok?: boolean; substitutes?: string };
};

export type DemandRequestResult = { request_id: string; request_ref: string; created: boolean;
  lines: { id: string; ref: string; line_no: number }[] };

/** One request and its lines, through the database function Python intake uses too (migration 147), so refs, line
 *  numbers, the channel list and basis rules are decided in one place. */
export async function createDemandRequest(
  client: Pick<PgTransaction, "query">, header: DemandRequestHeader, lines: DemandRequestLine[],
): Promise<DemandRequestResult> {
  const withIds = lines.map((line) => ({ id: `btd_${randomUUID()}`, ...line }));
  const { rows } = await client.query("select demand_request_create($1::jsonb, $2::jsonb) as result",
    [JSON.stringify(header), JSON.stringify(withIds)]);
  return rows[0].result as DemandRequestResult;
}

/** One more line on a request that already exists (the next line number). */
export async function addDemandLine(client: Pick<PgTransaction, "query">, requestId: string, line: DemandRequestLine) {
  const { rows } = await client.query("select demand_request_add_line($1, $2::jsonb) as line",
    [requestId, JSON.stringify({ id: `btd_${randomUUID()}`, ...line })]);
  return rows[0].line as { id: string; ref: string; line_no: number };
}

/** The request an earlier import of this source made, if any. */
export async function requestForSource(client: Pick<PgTransaction, "query">, sourceKey: string): Promise<string | null> {
  const { rows } = await client.query("select id from crm_demand_requests where source_key = $1", [sourceKey]);
  return rows[0]?.id ?? null;
}
