import { beforeEach, describe, expect, it, vi } from "vitest";

const rpc = vi.fn();
const from = vi.fn();
vi.mock("next/cache", () => ({ unstable_noStore: vi.fn(), revalidatePath: vi.fn() }));
vi.mock("@/lib/platform-admin/supabase", () => ({ getSupabaseAdminClient: () => ({ rpc, from }) }));

import { getBuyerReviews, reviewBuyerRequest } from "./actions";

beforeEach(() => {
  rpc.mockReset();
  from.mockReset();
});

describe("reviewBuyerRequest", () => {
  it("approves through the platform RPC", async () => {
    rpc.mockResolvedValue({ error: null });
    const result = await reviewBuyerRequest({ requestId: "r1", decision: "approved", reviewerName: " Ari " });
    expect(result).toEqual({ success: true });
    expect(rpc).toHaveBeenCalledWith("review_buyer_network_request", {
      p_request_id: "r1",
      p_status: "approved",
      p_reviewed_by: "Ari",
    });
  });

  it("requires an operator name without calling the database", async () => {
    const result = await reviewBuyerRequest({ requestId: "r1", decision: "rejected", reviewerName: " " });
    expect(result.success).toBe(false);
    expect(rpc).not.toHaveBeenCalled();
  });

  it("explains an already-decided application", async () => {
    rpc.mockResolvedValue({ error: { code: "P0002", message: "No pending" } });
    const result = await reviewBuyerRequest({ requestId: "r1", decision: "approved", reviewerName: "Ari" });
    expect(result).toEqual({ success: false, error: "This application is no longer pending" });
  });
});

describe("getBuyerReviews", () => {
  it("returns an empty list when nobody applied", async () => {
    from.mockReturnValue({
      select: () => ({ order: () => ({ limit: async () => ({ data: [], error: null }) }) }),
    });
    expect(await getBuyerReviews()).toEqual([]);
  });
});
