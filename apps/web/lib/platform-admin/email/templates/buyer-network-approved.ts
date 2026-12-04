import { sendRawEmail, type EmailResult } from "@/lib/platform-admin/email/send";
import { FROM_HELLO } from "@/lib/platform-admin/email/constants";
import { layout, heading, para, cta, divider, badge, esc, alexSignature } from "@/lib/platform-admin/email/html/layout";
import { TEXT_MUTED, BRAND_ACCENT } from "@/lib/platform-admin/email/brand";

export interface BuyerNetworkApprovedModel {
  recipient_name: string;
  /** Account name, shown so a multi-account user knows which one was approved. */
  company_name: string | null;
  /** Site origin, e.g. https://rebattery.io. */
  platform_url: string;
}

const STEPS = [
  "See trade lots in full, including details hidden from the public teaser",
  "Make offers or buy now, and message the seller through the platform",
  "Pay and manage the deal from your deal workspace",
];

function stepsList(steps: string[]): string {
  const items = steps
    .map(
      (step) =>
        `<tr>
          <td style="padding:0 0 12px 0;vertical-align:top;width:28px;">
            <span style="display:inline-block;width:20px;height:20px;background:rgba(231,243,70,0.13);border-radius:50%;text-align:center;line-height:20px;font-size:11px;font-weight:700;color:${BRAND_ACCENT};">&#10003;</span>
          </td>
          <td style="padding:0 0 12px 8px;font-size:14px;color:${TEXT_MUTED};line-height:1.5;vertical-align:top;">${esc(step)}</td>
        </tr>`,
    )
    .join("");

  return `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="margin:20px 0 4px;">${items}</table>`;
}

export function buildBuyerNetworkApprovedHtml(model: BuyerNetworkApprovedModel): string {
  const firstName = model.recipient_name.trim().split(/\s+/)[0] || model.recipient_name;
  const account = model.company_name?.trim() ? `${model.company_name.trim()} has` : "Your account has";

  const content =
    badge("Buyer network approved") +
    heading(`You're in, ${firstName}.`) +
    para(`${account} been reviewed and approved for the ReBattery buyer network. Here's what you can do now:`) +
    stepsList(STEPS) +
    divider() +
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
