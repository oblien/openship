import { composeMarkup, inlineImageSizes, validHttpsUrl } from "./compose-content";
import { escapeHtml } from "./escape-html";
import { managedAttachmentUsage } from "./schemas";

/** Every subscriber's copy carries the files, so campaigns get a lower limit than regular mail. */
export function newsletterImageUsage(images: string[]) {
  const sizes = inlineImageSizes(images);
  const { error, extra } = managedAttachmentUsage(sizes);
  return {
    extra,
    error:
      error || sizes.reduce((sum, size) => sum + size, 0) > 1024 * 1024
        ? "Use up to 10 images and 1 MiB in total, or link to hosted images."
        : undefined,
  };
}

export interface NewsletterContent {
  subject: string;
  body: string;
  formatted?: string;
  button?: { label: string; url: string };
  /** The design supplies its own header. The unsubscribe footer always stays. */
  hideHeading?: boolean;
}

export function messageHtml(content: Pick<NewsletterContent, "body" | "formatted">) {
  return content.formatted
    ? composeMarkup(content.formatted)
    : escapeHtml(content.body).replaceAll("\n", "<br>");
}

export { validHttpsUrl as newsletterButtonUrl };

export function renderNewsletter(content: NewsletterContent, list: string, unsubscribeUrl: string) {
  const { subject, body, button, hideHeading } = content;
  const action = button && validHttpsUrl(button.url) ? button : null;
  const text = [
    body,
    action && action.label + ": " + action.url,
    "Subscribed to " + list + ". Unsubscribe: " + unsubscribeUrl,
  ]
    .filter(Boolean)
    .join("\n\n");
  const html = `<!doctype html><html lang="en"><body style="margin:0;background:white;color:#202123;font:16px/1.65 Arial,sans-serif">
    <div style="max-width:${hideHeading ? "600px;margin:auto;padding:16px" : "545px;margin:auto;padding:36px 32px"};overflow-wrap:anywhere">
      ${
        hideHeading
          ? ""
          : `<strong style="font-size:13px;color:#64666a">${escapeHtml(list)}</strong>
      <h1 style="font-size:27px;line-height:1.25;letter-spacing:-.8px;margin:18px 0">${escapeHtml(subject)}</h1>`
      }
      <div>${messageHtml(content)}</div>
      ${action ? `<a style="display:inline-block;margin-top:24px;border-radius:9px;background:#202123;color:#fff;text-decoration:none;padding:10px 18px;font-size:14px" href="${escapeHtml(action.url)}">${escapeHtml(action.label)}</a>` : ""}
      <p style="font-size:12px;color:#71717a;margin:32px 0 0;border-top:1px solid #e4e4e7;padding-top:18px">
        You subscribed to ${escapeHtml(list)}. <a ses:no-track style="color:#52525b" href="${escapeHtml(unsubscribeUrl)}">Unsubscribe</a>
      </p>
    </div></body></html>`;
  return { text, html };
}
