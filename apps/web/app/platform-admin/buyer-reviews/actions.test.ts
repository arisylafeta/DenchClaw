import { beforeEach, describe, expect, it, vi } from "vitest";

const { rpc, from, sendEmail } = vi.hoisted(() => ({ rpc: vi.fn(), from: vi.fn(), sendEmail: vi.fn() }));
vi.mock("next/cache", () => ({ unstable_noStore: vi.fn(), revalidatePath: vi.fn() }));
vi.mock("@/lib/platform-admin/email/templates/buyer-network-approved", () => ({ sendBuyerNetworkApprovedEmail: sendEmail }));
vi.mock("@/lib/platform-admin/env", () => ({ getSiteEnv: () => ({ siteUrl: "https://rebattery.io" }) }));
vi.mock("@/lib/platform-admin/supabase", () => ({ getSupabaseAdminClient: () => ({ rpc, from }) }));

import { getBuyerReviews, reviewBuyerRequest } from "./actions";

beforeEach(() => {
  rpc.mockReset();
  from.mockReset();
  sendEmail.mockReset();
});

const approvedRow = { id: "r1", user_id: "u1", company_name: "Acme Storage Ltd" };
function userLookup(user: unknown) {
  from.mockReturnValue({ select: () => ({ eq: () => ({ maybeSingle: async () => ({ data: user }) }) }) });
}

describe("reviewBuyerRequest", () => {
  it("approves through the platform RPC and emails the applicant", async () => {
    rpc.mockResolvedValue({ data: approvedRow, error: null });
    userLookup({ full_name: "Sam Buyer", email: "sam@acme.example" });
    sendEmail.mockResolvedValue({ success: true, messageId: "m1" });
    const result = await reviewBuyerRequest({ requestId: "r1", decision: "approved", reviewerName: " Ari " });
    expect(result).toEqual({ success: true, emailSent: true });
    expect(sendEmail).toHaveBeenCalledWith("sam@acme.example", {
      recipient_name: "Sam Buyer",
      company_name: "Acme Storage Ltd",
      platform_url: "https://rebattery.io",
    });
    expect(rpc).toHaveBeenCalledWith("review_buyer_network_request", {
      p_request_id: "r1",
      p_status: "approved",
      p_reviewed_by: "Ari",
    });
  });

  it("keeps the approval and reports a failed email", async () => {
    rpc.mockResolvedValue({ data: approvedRow, error: null });
    userLookup({ full_name: "Sam Buyer", email: "sam@acme.example" });
    sendEmail.mockResolvedValue({ success: false, error: "stopped", detail: "Postmark sending is stopped" });
    const result = await reviewBuyerRequest({ requestId: "r1", decision: "approved", reviewerName: "Ari" });
    expect(result).toEqual({ success: true, emailSent: false, emailError: "Postmark sending is stopped" });
  });

  it("sends no email when rejecting", async () => {
    rpc.mockResolvedValue({ data: { ...approvedRow, status: "rejected" }, error: null });
    const result = await reviewBuyerRequest({ requestId: "r1", decision: "rejected", reviewerName: "Ari" });
    expect(result).toEqual({ success: true });
    expect(sendEmail).not.toHaveBeenCalled();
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
