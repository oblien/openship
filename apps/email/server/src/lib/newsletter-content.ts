import sanitizeHtml from "sanitize-html";
import { escapeHtml } from "./escape-html";
import { managedAttachmentUsage } from "./schemas";

const layout = ["align", "valign", "bgcolor", "width", "height"];
const styleProperty =
  /^(?:background(?:-color)?|border(?:-[a-z]+)*|box-sizing|color|direction|display|font(?:-[a-z]+)*|(?:max-|min-)?(?:height|width)|letter-spacing|line-height|list-style(?:-[a-z]+)*|margin(?:-[a-z]+)*|opacity|overflow(?:-wrap)?|padding(?:-[a-z]+)*|table-layout|text-[a-z-]+|vertical-align|white-space|word-break|word-spacing)$/;
const styleValue = /^[\w\s.,#%()'"!+-]+$/;

/** Keep layout and type styles. Drop anything that positions content over the
 * unsubscribe footer or loads a file. */
function newsletterStyle(style: string) {
  return style
    .split(";")
    .flatMap((declaration) => {
      const at = declaration.indexOf(":");
      const property = declaration.slice(0, at).trim().toLowerCase();
      const value = declaration.slice(at + 1).trim();
      const safe =
        styleProperty.test(property) &&
        styleValue.test(value) &&
        !/(?:url|image|image-set|expression|var|attr)\s*\(/i.test(value) &&
        !(property.startsWith("margin") && /(?:^|[\s(])-/.test(value));
      return safe ? property + ":" + value : [];
    })
    .join(";");
}

const uploadedImage = /^data:image\/(?:png|jpeg|gif|webp);base64,[A-Za-z0-9+/]+={0,2}$/;

/** Regular composer output and email layouts, without scripts, forms or remote CSS. */
export function newsletterMarkup(html: string) {
  return sanitizeHtml(html, {
    allowedTags: [
      ...["p", "br", "strong", "b", "em", "i", "s", "u", "mark", "small", "sub", "sup", "span"],
      ...["blockquote", "ol", "ul", "li", "h1", "h2", "h3", "h4", "code", "pre", "hr", "div"],
      ...["a", "img", "center", "table", "thead", "tbody", "tfoot", "tr", "td", "th"],
    ],
    allowedAttributes: {
      "*": ["style", "dir", "lang"],
      a: ["href", "title"],
      img: ["src", "alt", "title", "width", "height", "border"],
      table: [...layout, "role", "border", "cellpadding", "cellspacing"],
      tr: layout,
      td: [...layout, "colspan", "rowspan"],
      th: [...layout, "colspan", "rowspan"],
      div: ["align"],
      p: ["align"],
    },
    allowedSchemes: ["https", "http", "mailto", "tel"],
    allowedSchemesByTag: { img: ["https", "data"] },
    allowProtocolRelative: false,
    nonTextTags: ["script", "style", "textarea", "option", "noscript", "title"],
    transformTags: {
      "*": (tagName, { style, ...attribs }) => {
        const safe = style && newsletterStyle(style);
        return { tagName, attribs: safe ? { ...attribs, style: safe } : attribs };
      },
    },
    exclusiveFilter: ({ tag, attribs: { src } }) =>
      tag === "img" && !(src && (/^https:\/\//i.test(src) || uploadedImage.test(src))),
    nestingLimit: 100,
    parseStyleAttributes: false,
  });
}

/** Replace uploaded images with cid:image-N references. Sends attach them inline,
 * and the HTML editor and agents can read the markup without the encoded files. */
export function detachImages(html: string) {
  const images: string[] = [];
  const markup = html.replace(/ src="(data:image\/[^"]+)"/g, (_, image: string) => {
    if (!images.includes(image)) images.push(image);
    return ' src="cid:image-' + (images.indexOf(image) + 1) + '"';
  });
  return { html: markup, images };
}

export function newsletterImages(images: string[]) {
  return images.map((image, index) => {
    const type = image.slice(5, image.indexOf(";"));
    const base64 = image.slice(image.indexOf(",") + 1);
    const id = "image-" + (index + 1);
    return { name: id + "." + type.slice(6), type, base64, contentId: id };
  });
}

/** Every subscriber's copy carries the files, so campaigns get a lower limit than regular mail. */
export function newsletterImageUsage(images: string[]) {
  const sizes = images.map((image) => {
    const data = image.slice(image.indexOf(",") + 1).replace(/=+$/, "");
    return Math.floor((data.length * 3) / 4);
  });
  const { error, extra } = managedAttachmentUsage(sizes);
  return {
    extra,
    error:
      error || sizes.reduce((sum, size) => sum + size, 0) > 1024 * 1024
        ? "Use up to 10 images and 1 MiB in total, or link to hosted images."
        : undefined,
  };
}

export function attachImages(html: string, images: string[]) {
  return html.replace(
    /(\ssrc\s*=\s*)(["'])cid:image-(\d+)\2/gi,
    (match, attribute: string, quote: string, n: string) => {
      const image = images[Number(n) - 1];
      return image ? attribute + quote + image + quote : match;
    },
  );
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
  const { subject, body, button, hideHeading } = content;
  const action = button && newsletterButtonUrl(button.url) ? button : null;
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
