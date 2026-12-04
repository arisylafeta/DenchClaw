import { sendRawEmail, type EmailResult } from "@/lib/platform-admin/email/send";
import { FROM_HELLO } from "@/lib/platform-admin/email/constants";
import { layout, heading, para, cta, alexSignature } from "@/lib/platform-admin/email/html/platform-layout";

export interface BuyerNetworkApprovedModel {
  recipient_name: string;
  /** Account name, shown so a multi-account user knows which one was approved. */
  company_name: string | null;
  /** Site origin, e.g. https://rebattery.io. */
  platform_url: string;
}

export function buildBuyerNetworkApprovedHtml(model: BuyerNetworkApprovedModel): string {
  const firstName = model.recipient_name.trim().split(/\s+/)[0] || model.recipient_name;
  const account = model.company_name?.trim() ? `${model.company_name.trim()} has` : "Your account has";

  const content =
    heading(`You're approved, ${firstName}`) +
    para(`${account} been approved for the ReBattery buyer network. You can now see trade lots in full, make offers and message sellers through the platform.`) +
    cta("View trade lots", `${model.platform_url.replace(/\/+$/, "")}/trade-lots`) +
    alexSignature();

  return layout(content, "You're approved for ReBattery trade lots.");
}

export async function sendBuyerNetworkApprovedEmail(
  recipientEmail: string,
  model: BuyerNetworkApprovedModel,
): Promise<EmailResult> {
  return sendRawEmail({
    to: recipientEmail,
    subject: "You're approved for ReBattery trade lots",
    html: buildBuyerNetworkApprovedHtml(model),
    from: FROM_HELLO,
    tag: "buyer-network-approved",
  });
}
