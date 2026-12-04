// @vitest-environment jsdom
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";

import { BuyerReviewsClient } from "./buyer-reviews-client";

const reviewBuyerRequest = vi.hoisted(() => vi.fn());
vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh: vi.fn() }) }));
vi.mock("./actions", () => ({ reviewBuyerRequest }));
vi.mock("sonner", () => ({ toast: { error: vi.fn(), success: vi.fn(), warning: vi.fn() } }));

const review = {
  id: "req-1",
  status: "pending" as const,
  accountId: "acc-1",
  accountName: "Acme Storage Ltd",
  companyName: "Acme Storage Ltd",
  companyNumber: "01234567",
  phone: "+44 20 0000 0000",
  applicantName: "Sam Buyer",
  applicantEmail: "sam@acme.example",
  orderSize: "2_10mwh",
  useCase: "energy_storage",
  message: "We build BESS sites.",
  networkStatus: "none",
  createdAt: "2026-12-04T10:00:00.000Z",
  reviewedAt: null,
  reviewedBy: null,
};

describe("BuyerReviewsClient", () => {
  it("lists pending applications and hides decided ones by default", () => {
    render(<BuyerReviewsClient reviews={[review, { ...review, id: "req-2", accountName: "Old Co", status: "approved" }]} />);
    expect(screen.getByText("Acme Storage Ltd")).toBeInTheDocument();
    expect(screen.queryByText("Old Co")).not.toBeInTheDocument();
  });

  it("shows the application and approves with the operator name", async () => {
    reviewBuyerRequest.mockResolvedValue({ success: true });
    const user = userEvent.setup();
    render(<BuyerReviewsClient reviews={[review]} />);

    await user.click(screen.getByRole("button", { name: "Review" }));
    expect(screen.getAllByText("2 to 10 MWh").length).toBeGreaterThan(1);
    expect(screen.getAllByText("Energy storage").length).toBeGreaterThan(1);

    await user.type(screen.getByLabelText("Operator name"), "Ari Polglase");
    await user.click(screen.getByRole("button", { name: "Approve" }));
    expect(reviewBuyerRequest).toHaveBeenCalledWith({ requestId: "req-1", decision: "approved", reviewerName: "Ari Polglase" });
  });
});
