import { escapeHtml } from "./escape-html";

/** Shared by the isolated composer preview and the sending worker. Never accept raw HTML. */
export interface NewsletterContent {
  subject: string;
  body: string;
  button?: { label: string; url: string };
}

export function renderNewsletter(content: NewsletterContent, list: string, unsubscribeUrl: string) {
  const { subject, body, button } = content;
  const action = button && /^https:\/\//i.test(button.url) ? button : null;
  const text = [
    body,
    action && action.label + ": " + action.url,
    "Subscribed to " + list + ". Unsubscribe: " + unsubscribeUrl,
  ]
    .filter(Boolean)
    .join("\n\n");
  const html = `<!doctype html><html lang="en"><body style="margin:0;background:white;color:#202123;font:16px/1.65 Arial,sans-serif">
    <div style="max-width:545px;margin:auto;padding:36px 32px;overflow-wrap:anywhere">
      <strong style="font-size:13px;color:#64666a">${escapeHtml(list)}</strong>
      <h1 style="font-size:27px;line-height:1.25;letter-spacing:-.8px;margin:18px 0">${escapeHtml(subject)}</h1>
      <div>${escapeHtml(body).replaceAll("\n", "<br>")}</div>
      ${action ? `<a style="display:inline-block;margin-top:24px;border-radius:9px;background:#202123;color:#fff;text-decoration:none;padding:10px 18px;font-size:14px" href="${escapeHtml(action.url)}">${escapeHtml(action.label)}</a>` : ""}
      <p style="font-size:12px;color:#71717a;margin:32px 0 0;border-top:1px solid #e4e4e7;padding-top:18px">
        You subscribed to ${escapeHtml(list)}. <a ses:no-track style="color:#52525b" href="${escapeHtml(unsubscribeUrl)}">Unsubscribe</a>
      </p>
    </div></body></html>`;
  return { text, html };
}
