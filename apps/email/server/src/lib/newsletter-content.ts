import sanitizeHtml from "sanitize-html";
import { escapeHtml } from "./escape-html";

/** Only the composer's formatting survives. Links are separate validated fields. */
export function newsletterMarkup(html: string) {
  return sanitizeHtml(html, {
    allowedTags: [
      "p",
      "br",
      "strong",
      "b",
      "em",
      "i",
      "s",
      "u",
      "blockquote",
      "ol",
      "ul",
      "li",
      "h1",
      "h2",
      "h3",
      "code",
      "pre",
    ],
    allowedAttributes: {},
    nestingLimit: 20,
    parseStyleAttributes: false,
  });
}

export interface NewsletterContent {
  subject: string;
  body: string;
  formatted?: string;
  button?: { label: string; url: string };
}

export function messageHtml(content: Pick<NewsletterContent, "body" | "formatted">) {
  return content.formatted
    ? newsletterMarkup(content.formatted)
    : escapeHtml(content.body).replaceAll("\n", "<br>");
}

export function newsletterButtonUrl(value: string) {
  if (!/^https:\/\//i.test(value) || /[\s\\]/.test(value)) return false;
  try {
    const url = new URL(value);
    return !url.username && !url.password;
  } catch {
    return false;
  }
}

export function renderNewsletter(content: NewsletterContent, list: string, unsubscribeUrl: string) {
  const { subject, body, button } = content;
  const action = button && newsletterButtonUrl(button.url) ? button : null;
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
      <div>${messageHtml(content)}</div>
      ${action ? `<a style="display:inline-block;margin-top:24px;border-radius:9px;background:#202123;color:#fff;text-decoration:none;padding:10px 18px;font-size:14px" href="${escapeHtml(action.url)}">${escapeHtml(action.label)}</a>` : ""}
      <p style="font-size:12px;color:#71717a;margin:32px 0 0;border-top:1px solid #e4e4e7;padding-top:18px">
        You subscribed to ${escapeHtml(list)}. <a ses:no-track style="color:#52525b" href="${escapeHtml(unsubscribeUrl)}">Unsubscribe</a>
      </p>
    </div></body></html>`;
  return { text, html };
}
