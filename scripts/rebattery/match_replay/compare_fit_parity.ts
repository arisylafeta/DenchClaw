// Sorts rows with the real compareFit (apps/web/lib/match/ranking.ts) so test_match_replay can check the Python twin
// (rules.py _fit_key) puts the same rows in the same order. Input: a JSON file with [{ id, product_tier, ... }] in
// the twin's snake_case; output: the ids, best first.
import fs from "node:fs";
import { compareFit, type FitKeys } from "../../../apps/web/lib/match/ranking.ts";

type Row = {
  id: string; product_tier: number; chem_differs: boolean; freshness: number; key_account: boolean; d_tier: string | null;
  fills: number; line_recency: number; price_fit: number; price_basis: number; price_margin: number; size_gap: number;
};
const rows = JSON.parse(fs.readFileSync(process.argv[2], "utf8")) as Row[];
const keyed = rows.map((row): [string, FitKeys] => [row.id, {
  id: row.id, productTier: row.product_tier, chemDiffers: row.chem_differs, freshness: row.freshness,
  keyAccount: row.key_account, dTier: row.d_tier, fills: row.fills, lineRecency: row.line_recency,
  priceFit: row.price_fit, priceBasis: row.price_basis, priceMargin: row.price_margin, sizeGap: row.size_gap,
}]);
keyed.sort((a, b) => compareFit(a[1], b[1]));
process.stdout.write(JSON.stringify(keyed.map(([id]) => id)));
