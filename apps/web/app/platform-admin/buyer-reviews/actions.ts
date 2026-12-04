"use server";

import { unstable_noStore as noStore, revalidatePath } from "next/cache";
import { readRowsInBatches } from "@/lib/platform-admin/queries";
import { getSiteEnv } from "@/lib/platform-admin/env";
import { getSupabaseAdminClient } from "@/lib/platform-admin/supabase";
import { sendBuyerNetworkApprovedEmail } from "@/lib/platform-admin/email/templates/buyer-network-approved";
import type {
  BuyerReviewActionResult,
  BuyerReviewListItem,
  BuyerReviewStatus,
} from "./types";

type RequestRow = {
  id: string;
  account_id: string;
  user_id: string;
  message: string | null;
  order_size: string | null;
  use_case: string | null;
  company_name: string | null;
  company_number: string | null;
  phone: string | null;
  status: BuyerReviewStatus;
  reviewed_by: string | null;
  reviewed_at: string | null;
  created_at: string;
};
type AccountRow = { id: string; name: string; buyer_network_status: string };
type UserRow = { id: string; full_name: string | null; email: string | null };

const REQUEST_COLUMNS =
  "id, account_id, user_id, message, order_size, use_case, company_name, company_number, phone, status, reviewed_by, reviewed_at, created_at";

function adminDb() {
  // The admin app's copied generated types predate the buyer network tables.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  return getSupabaseAdminClient() as any;
}

/** Trade lot (buyer network) applications, newest first. */
export async function getBuyerReviews(): Promise<BuyerReviewListItem[]> {
  noStore();
  const db = adminDb();
  const { data, error } = await db
    .from("buyer_network_requests")
    .select(REQUEST_COLUMNS)
    .order("created_at", { ascending: false })
    .limit(500);
  if (error) throw new Error(error.message);
  const requests = (data ?? []) as RequestRow[];
  if (!requests.length) return [];

  const accountIds = [...new Set(requests.map((r) => r.account_id))];
  const userIds = [...new Set(requests.map((r) => r.user_id))];
  const [accountRows, userRows] = await Promise.all([
    readRowsInBatches<AccountRow>(accountIds, (ids) =>
      db.from("accounts").select("id, name, buyer_network_status").in("id", ids)),
    readRowsInBatches<UserRow>(userIds, (ids) =>
      db.from("users").select("id, full_name, email").in("id", ids)),
  ]);
  const accounts = new Map(accountRows.map((a) => [a.id, a]));
  const users = new Map(userRows.map((u) => [u.id, u]));

  return requests.map((r) => {
    const account = accounts.get(r.account_id);
    const user = users.get(r.user_id);
    return {
      id: r.id,
      status: r.status,
      accountId: r.account_id,
      accountName: account?.name ?? r.company_name ?? "Unknown account",
      companyName: r.company_name,
      companyNumber: r.company_number,
      phone: r.phone,
      applicantName: user?.full_name ?? null,
      applicantEmail: user?.email ?? null,
      orderSize: r.order_size,
      useCase: r.use_case,
      message: r.message,
      networkStatus: account?.buyer_network_status ?? "none",
      createdAt: r.created_at,
      reviewedAt: r.reviewed_at,
      reviewedBy: r.reviewed_by,
    };
  });
}

/**
 * Approves or rejects a pending application through the platform's
 * review_buyer_network_request(), which also sets the account's
 * buyer_network_status on approval.
 */
export async function reviewBuyerRequest(input: {
  requestId: string;
  decision: "approved" | "rejected";
  reviewerName: string;
}): Promise<BuyerReviewActionResult> {
  try {
    const reviewerName = input.reviewerName.trim();
    if (reviewerName.length < 2 || reviewerName.length > 100) {
      throw new Error("Enter the reviewing operator's name");
    }
    if (input.decision !== "approved" && input.decision !== "rejected") {
      throw new Error("Decision must be approved or rejected");
    }
    const db = adminDb();
    const { data: reviewed, error } = await db.rpc("review_buyer_network_request", {
      p_request_id: input.requestId,
      p_status: input.decision,
      p_reviewed_by: reviewerName,
    });
    if (error) {
      throw new Error(
        error.code === "P0002" ? "This application is no longer pending" : error.message,
      );
    }
    if (input.decision === "approved") {
      // The approval is saved; a failed email is reported, not rolled back.
      const emailError = await sendApprovalEmail(
        db,
        (Array.isArray(reviewed) ? reviewed[0] : reviewed) as RequestRow | null,
      );
      revalidatePath("/platform-admin/buyer-reviews");
      return emailError
        ? { success: true, emailSent: false, emailError }
        : { success: true, emailSent: true };
    }
    revalidatePath("/platform-admin/buyer-reviews");
    return { success: true };
  } catch (error) {
    return {
      success: false,
      error: error instanceof Error ? error.message : "Could not save the decision",
    };
  }
}

/** Confirmation to the applicant. Returns an error message, or null when sent. */
async function sendApprovalEmail(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  db: any,
  request: RequestRow | null,
): Promise<string | null> {
  if (!request) return "Approved, but the application could not be read back to email the buyer";
  const { data: user } = await db
    .from("users")
    .select("full_name, email")
    .eq("id", request.user_id)
    .maybeSingle();
  if (!user?.email) return "No email address on file for the applicant";
  const result = await sendBuyerNetworkApprovedEmail(user.email, {
    recipient_name: user.full_name ?? user.email,
    company_name: request.company_name,
    platform_url: getSiteEnv().siteUrl,
  });
  return result.success ? null : (result.detail ?? result.error);
}
