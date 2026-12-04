import { describe, expect, it, vi } from "vitest";

vi.mock("@/lib/platform-admin/email/send", () => ({ sendRawEmail: vi.fn() }));

import { buildBuyerNetworkApprovedHtml } from "./buyer-network-approved";

describe("buildBuyerNetworkApprovedHtml", () => {
  it("greets by first name, names the account and links to trade lots", () => {
    const html = buildBuyerNetworkApprovedHtml({
      recipient_name: "Sam Buyer",
      company_name: "Acme <Storage> Ltd",
      platform_url: "https://rebattery.io/",
    });
    expect(html).toContain("approved, Sam");
    expect(html).toContain("Acme &lt;Storage&gt; Ltd has");
    expect(html).toContain('href="https://rebattery.io/trade-lots"');
  });
});
