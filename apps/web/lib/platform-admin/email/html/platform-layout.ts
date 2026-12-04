/**
 * Platform email layout, copied verbatim from rebattery-platform
 * lib/notifications/email/layout/html.ts so admin-sent emails match the emails
 * the platform sends. Token values are resolved from the platform's globals.css.
 */

const BG_CARD = "#FFFFFF";
const BG_PAGE = "#F2F2F2";
const BORDER_FAINT = "#F0F0F0";
const BORDER_SOFT = "#E0E0E0";
const BRAND_ACCENT = "#E7F346";
const TEXT_BODY = "#3D3D3D";
const TEXT_DARK = "#0A0A0A";
const TEXT_QUIET = "#737373";

const LIME = BRAND_ACCENT;
const BLACK = TEXT_DARK;
const LOGO_URL = "https://www.rebattery.io/rebattery-logo-all-black.png";
const FONT = "-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif";

export function layout(content: string, preview?: string): string {
  const previewSnippet = preview
    ? `<div style="display:none;max-height:0;overflow:hidden;mso-hide:all;">${esc(preview)}&zwnj;&nbsp;&#847;&zwnj;&nbsp;&#847;</div>`
    : "";

  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8" />
<meta name="viewport" content="width=device-width,initial-scale=1" />
<meta http-equiv="X-UA-Compatible" content="IE=edge" />
<title>ReBattery</title>
<style>
@media only screen and (max-width:480px) {
  .rb-page { padding:16px 8px 24px !important; }
  .rb-card { padding:24px 20px 26px !important; }
  .rb-foot { padding:16px 20px 0 !important; }
}
</style>
</head>
<body style="margin:0;padding:0;background:${BG_PAGE};font-family:${FONT};color:${BLACK};">
${previewSnippet}
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:${BG_PAGE};">
  <tr>
    <td align="center" class="rb-page" style="padding:32px 16px 40px;">
      <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:580px;">
        <tr>
          <td class="rb-card" style="background:${BG_CARD};border:1px solid ${BORDER_SOFT};border-top:3px solid ${LIME};border-radius:8px;padding:30px 32px 32px;">
            <a href="https://rebattery.io" target="_blank" style="display:inline-block;text-decoration:none;margin:0 0 26px;">
              <img src="${LOGO_URL}" width="104" alt="ReBattery" style="display:block;width:104px;height:auto;border:0;outline:none;text-decoration:none;" />
            </a>
            ${content}
          </td>
        </tr>
        <tr>
          <td class="rb-foot" style="padding:18px 32px 0;font-size:12px;line-height:18px;color:${TEXT_QUIET};">
            ReBattery &nbsp;&middot;&nbsp;
            <a href="https://rebattery.io" style="color:${TEXT_QUIET};text-decoration:none;">rebattery.io</a>
            &nbsp;&middot;&nbsp;
            <a href="mailto:support@rebattery.io" style="color:${TEXT_QUIET};text-decoration:none;">support@rebattery.io</a>
          </td>
        </tr>
      </table>
    </td>
  </tr>
</table>
</body>
</html>`;
}

export function heading(text: string): string {
  return `<h1 style="margin:0 0 12px;font-size:21px;line-height:1.3;font-weight:600;letter-spacing:-0.2px;color:${BLACK};">${esc(text)}</h1>`;
}

export function para(text: string): string {
  return `<p style="margin:0 0 18px;font-size:15px;line-height:24px;color:${TEXT_BODY};">${esc(text)}</p>`;
}

/** Compact black button. One per email; secondary actions are inline links. */
export function cta(label: string, url: string): string {
  return `<table role="presentation" cellpadding="0" cellspacing="0" style="margin:8px 0 24px;">
  <tr>
    <td style="background:${BLACK};border-radius:8px;">
      <a href="${esc(url)}" target="_blank" style="display:inline-block;padding:12px 20px;font-size:14px;line-height:20px;font-weight:600;color:${BG_CARD};text-decoration:none;border-radius:8px;">${esc(label)}</a>
    </td>
  </tr>
</table>`;
}

export function divider(): string {
  return `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="margin:22px 0;">
  <tr>
    <td style="border-top:1px solid ${BORDER_FAINT};font-size:0;line-height:0;">&nbsp;</td>
  </tr>
</table>`;
}

export function sectionLabel(text: string): string {
  return `<p style="margin:8px 0 8px;font-size:13px;line-height:20px;font-weight:600;color:${BLACK};">${esc(text)}</p>`;
}

/** Facts between two hairlines, no fill. Pair with kv(). */
export function factBox(content: string): string {
  return `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="margin:0 0 22px;border-top:1px solid ${BORDER_FAINT};border-bottom:1px solid ${BORDER_FAINT};">
  <tr>
    <td style="padding:8px 0;">
      ${content}
    </td>
  </tr>
</table>`;
}

export function kv(label: string, value: string): string {
  return `<table role="presentation" width="100%" cellpadding="0" cellspacing="0">
  <tr>
    <td style="padding:6px 12px 6px 0;font-size:14px;line-height:20px;color:${TEXT_QUIET};width:40%;vertical-align:top;">${esc(label)}</td>
    <td style="padding:6px 0;font-size:14px;line-height:20px;color:${BLACK};vertical-align:top;text-align:right;">${esc(value)}</td>
  </tr>
</table>`;
}

export function note(text: string): string {
  return `<p style="margin:16px 0 0;font-size:13px;line-height:20px;color:${TEXT_QUIET};">${esc(text)}</p>`;
}

export function esc(str: string): string {
  return str
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

export function alexSignature(): string {
  return `<table role="presentation" cellpadding="0" cellspacing="0" style="margin:24px 0 0;">
  <tr>
    <td style="padding:16px 0 0;border-top:1px solid ${BORDER_SOFT};">
      <table role="presentation" cellpadding="0" cellspacing="0">
        <tr>
          <td style="vertical-align:middle;padding-right:14px;">
            <img src="${LOGO_URL}" alt="ReBattery" width="110" style="display:block;border:0;" />
          </td>
          <td style="vertical-align:middle;">
            <p style="margin:0 0 2px;font-size:14px;color:${BLACK};line-height:1.5;">Alex Polglase</p>
            <p style="margin:0 0 2px;font-size:13px;color:${TEXT_QUIET};line-height:1.5;">Founder</p>
            <p style="margin:0;font-size:13px;color:${TEXT_QUIET};line-height:1.5;">ReBattery</p>
            <p style="margin:6px 0 0;font-size:13px;color:${TEXT_QUIET};line-height:1.5;">
              <a href="https://rebattery.io" style="color:${TEXT_QUIET};text-decoration:none;">www.rebattery.io</a>
              &nbsp;|&nbsp;
              <a href="mailto:alex@rebattery.io" style="color:${TEXT_QUIET};text-decoration:none;">alex@rebattery.io</a>
            </p>
          </td>
        </tr>
      </table>
    </td>
  </tr>
</table>`;
}
