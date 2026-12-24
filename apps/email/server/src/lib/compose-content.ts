import sanitizeHtml from "sanitize-html";

const layout = ["align", "valign", "bgcolor", "width", "height"];
const styleProperty =
  /^(?:background(?:-color)?|border(?:-[a-z]+)*|box-sizing|color|direction|display|font(?:-[a-z]+)*|(?:max-|min-)?(?:height|width)|letter-spacing|line-height|list-style(?:-[a-z]+)*|margin(?:-[a-z]+)*|opacity|overflow(?:-wrap)?|padding(?:-[a-z]+)*|table-layout|text-[a-z-]+|vertical-align|white-space|word-break|word-spacing)$/;
const styleValue = /^[\w\s.,#%()'"!+-]+$/;

/** Keep layout and type styles. Drop anything that positions content over the
 * unsubscribe footer or loads a file. */
function layoutStyle(style: string) {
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
        !(property.startsWith("margin") && /[-(]/.test(value));
      return safe ? property + ":" + value : [];
    })
    .join(";");
}

const uploadedImage = /^data:image\/(?:png|jpeg|gif|webp);base64,[A-Za-z0-9+/]+={0,2}$/;

/** Strict subset for authoring email layouts. Received mail has its own read-pane policy. */
export function composeMarkup(html: string) {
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
        const safe = style && layoutStyle(style);
        return { tagName, attribs: safe ? { ...attribs, style: safe } : attribs };
      },
    },
    exclusiveFilter: ({ tag, attribs: { src } }) =>
      tag === "img" && !(src && (validHttpsUrl(src) || uploadedImage.test(src))),
    nestingLimit: 100,
    parseStyleAttributes: false,
  });
}

/** Replace uploaded images with cid:image-N references. Sends attach them inline,
 * and the HTML editor and agents can read the markup without the encoded files. */
export function detachImages(html: string, prefix = "image-") {
  const images = new Map<string, number>();
  const markup = html.replace(
    /(<img\b[^<>]*?\s)src="(data:image\/[^"]+)"/gi,
    (match, before: string, image: string) => {
      if (!uploadedImage.test(image)) return match;
      if (!images.has(image)) images.set(image, images.size + 1);
      return before + 'src="cid:' + prefix + images.get(image) + '"';
    },
  );
  return { html: markup, images: [...images.keys()] };
}

/** Convert only newly composed images. Forwarded messages can already have
 * their own content IDs, which must continue to resolve to the original files. */
export function prepareInlineImages(body: string, existing: { contentId?: string }[] = []) {
  let prefix = "image-";
  let index = 0;
  while (existing.some((file) => file.contentId?.toLowerCase().startsWith(prefix)))
    prefix = "inline-" + ++index + "-";
  const { html, images } = detachImages(body, prefix);
  const attachments = images.map((image, index) => {
    const type = image.slice(5, image.indexOf(";"));
    const base64 = image.slice(image.indexOf(",") + 1);
    const id = prefix + (index + 1);
    return { name: id + "." + type.slice(6), type, base64, contentId: id };
  });
  return { html, attachments };
}

export function inlineImageSizes(images: string[]) {
  return images.map((image) => {
    const data = image.slice(image.indexOf(",") + 1).replace(/=+$/, "");
    return Math.floor((data.length * 3) / 4);
  });
}

export const maxDesignLength = 1_500_000;
export const maxMailLength = 256_000;
export const designSizeError = "This email is too large. Use smaller or hosted images.";

/** Bound the expanded body, including repeated references, before allocating
 * it. Draft IDs are resolved only against images owned by this message. */
export function resolveDesign(
  source: string,
  images: string[],
  limit = maxDesignLength,
): { html: string; error?: never } | { error: string; html?: never } {
  const oversized = { error: designSizeError };
  let size = source.length;
  if (size > limit) return oversized;
  let missing = false;
  const html = source.replace(
    /(<img\b[^<>]*?\ssrc\s*=\s*)(["'])cid:image-(\d+)\2/gi,
    (match: string, attribute: string, quote: string, n: string) => {
      const image = images[Number(n) - 1];
      if (!image) {
        missing = true;
        return "";
      }
      size += attribute.length + 2 + image.length - match.length;
      if (size > limit) return "";
      return attribute + quote + image + quote;
    },
  );
  if (size > limit) return oversized;
  if (missing || /<img\b[^<>]*?\ssrc\s*=\s*["']?cid:/i.test(html))
    return {
      error: "An image is missing from this draft. Upload it again or use an HTTPS image URL.",
    };
  const clean = composeMarkup(html);
  if (clean.length > limit) return oversized;
  return { html: clean };
}

export function validHttpsUrl(value: string) {
  if (!/^https:\/\//i.test(value) || /[\s\\]/.test(value)) return false;
  try {
    const url = new URL(value);
    return !url.username && !url.password;
  } catch {
    return false;
  }
}
