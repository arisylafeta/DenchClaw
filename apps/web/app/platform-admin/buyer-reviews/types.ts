export type BuyerReviewStatus = "pending" | "approved" | "rejected";

export type BuyerReviewListItem = {
  id: string;
  status: BuyerReviewStatus;
  accountId: string;
  accountName: string;
  /** Account name now; companyName is the snapshot taken when they applied. */
  companyName: string | null;
  companyNumber: string | null;
  phone: string | null;
  applicantName: string | null;
  applicantEmail: string | null;
  orderSize: string | null;
  useCase: string | null;
  message: string | null;
  /** accounts.buyer_network_status right now. */
  networkStatus: string;
  createdAt: string;
  reviewedAt: string | null;
  reviewedBy: string | null;
};

export type BuyerReviewActionResult =
  | { success: true; emailSent?: boolean; emailError?: string }
  | { success: false; error: string };
