import Color from "color";

export type MailTheme = "light" | "dark";
export type PreviewAttachment = { contentId?: string; type: string; base64: string };

type ColorValue = ReturnType<typeof Color>;

/** WCAG AA for body text. */
const MIN_TEXT_CONTRAST = 4.5;
/** Sender surfaces brighter than this are re-toned for the dark read pane. */
const LIGHT_SURFACE_LUMINANCE = 0.5;
/** Re-toned surfaces stay dark enough to read as part of the pane. */
const MAX_DARK_SURFACE_LIGHTNESS = 35;
const FALLBACK_DARK_PANE = "#1a1a1a";
const FALLBACK_DARK_TEXT = "#fafafa";
const BORDER_SIDES = ["top", "right", "bottom", "left"] as const;

const FONT_RULE = `
  :host, :host * {
    font-family: 'Gellix', 'SF Arabic', -apple-system, BlinkMacSystemFont, 'Segoe UI', system-ui, sans-serif;
  }
`;

// Shadow roots isolate selectors, but still inherit text colors from the app.
const THEME_RULES: Record<MailTheme, string> = {
  // The light UI keeps messages on their own paired white paper; sender inline
  // styles take priority.
  light: `
    :host > .mail-document {
      display: flow-root;
      color: #1a1a1a;
      background-color: #fff;
      color-scheme: only light;
    }
  `,
  // The dark UI shows the message on the read pane itself, in the pane's text
  // color. Sender colors are re-toned after rendering so that a white card
  // never ends up behind the pane's white text.
  dark: `
    :host > .mail-document {
      display: flow-root;
      color: inherit;
      background-color: transparent;
      color-scheme: only dark;
    }
    .mail-document a {
      color: var(--mainBlue, #437dfb);
    }
  `,
};

/** Render server-sanitized HTML only. This function is not an HTML sanitizer. */
export function renderSanitizedMailHtml(
  root: ShadowRoot,
  html: string,
  theme: MailTheme = "light",
  attachments?: readonly PreviewAttachment[],
) {
  const document = root.ownerDocument;
  const style = document.createElement("style");
  style.textContent = FONT_RULE + THEME_RULES[theme];
  const content = document.createElement("div");
  content.className = "mail-document";
  content.innerHTML = html;
  // Scheduled mail hasn't been through the MIME reader that resolves cid: images.
  if (attachments?.length) {
    const images = new Map<string, string>();
    for (const { contentId, type, base64 } of attachments) {
      if (contentId && base64 && /^image\/(png|jpe?g|gif|webp|avif|bmp)$/i.test(type)) {
        images.set(contentId, `data:${type};base64,${base64}`);
      }
    }
    for (const img of content.querySelectorAll<HTMLImageElement>('img[src^="cid:" i]')) {
      const src = images.get(img.getAttribute("src")!.slice(4));
      if (src) img.src = src;
    }
  }
  root.replaceChildren(style, content);
  if (theme === "dark") adaptColorsToDarkPane(root.host, content);
}

type Frame = {
  element: Element;
  background: ColorValue;
  text: ColorValue;
  /** The background is the sender's own color, unchanged. */
  senderBackground: boolean;
  /** The text color is the sender's own color, unchanged. */
  senderText: boolean;
  /** Inside a gradient or image background whose brightness cannot be measured. */
  frozen: boolean;
};

/**
 * Re-tone sender colors for the dark pane. Only inline styles and `bgcolor`
 * carry sender colors: the sanitizer drops `<style>` elements. Light surfaces
 * and borders become dark ones with the same hue. Text is changed only where
 * this re-toning (or the pane's own colors) made it hard to read; a pairing the
 * sender chose, such as white on a brand-blue button, is left exactly as sent.
 */
function adaptColorsToDarkPane(host: Element, content: HTMLElement) {
  const pane = findPaneBackground(host) ?? Color(FALLBACK_DARK_PANE);
  const view = content.ownerDocument.defaultView;
  const paneText = parseColor(view?.getComputedStyle(content).color) ?? Color(FALLBACK_DARK_TEXT);
  const stack: Frame[] = Array.from(content.children, (element) => ({
    element,
    background: pane,
    text: paneText,
    senderBackground: false,
    senderText: false,
    frozen: false,
  }));

  while (stack.length > 0) {
    const frame = stack.pop()!;
    const { element } = frame;
    const style = (element as HTMLElement).style;
    let { background, text, senderBackground, senderText, frozen } = frame;

    if (style && !frozen) {
      const backgroundImage = style.backgroundImage?.trim().toLowerCase();
      if (backgroundImage && backgroundImage !== "none" && backgroundImage !== "initial") {
        frozen = true;
      } else {
        const ownBackground =
          parseColor(style.backgroundColor) ?? parseColor(element.getAttribute("bgcolor"));
        if (ownBackground && ownBackground.alpha() > 0) {
          const retone = isLightSurface(ownBackground);
          const toned = retone ? toDarkSurface(ownBackground, pane) : ownBackground;
          if (retone) style.setProperty("background-color", cssColor(toned));
          background = composite(toned, background);
          senderBackground = !retone && (ownBackground.alpha() >= 1 || senderBackground);
        }

        for (const side of BORDER_SIDES) {
          const property = `border-${side}-color`;
          const border = parseColor(style.getPropertyValue(property));
          if (border && isLightSurface(border)) {
            style.setProperty(property, cssColor(toDarkSurface(border, pane)));
          }
        }

        const ownText = parseColor(style.color);
        if (ownText) {
          text = composite(ownText, background);
          senderText = true;
        }
        // Inherited pairs were already checked on the ancestor that set them.
        if ((ownText || ownBackground) && !(senderText && senderBackground)) {
          const readable = readableOn(text, background);
          if (readable !== text) {
            style.setProperty("color", cssColor(readable));
            text = readable;
            senderText = false;
          }
        }
      }
    }

    for (const child of Array.from(element.children)) {
      stack.push({ element: child, background, text, senderBackground, senderText, frozen });
    }
  }
}

function findPaneBackground(host: Element): ColorValue | undefined {
  const view = host.ownerDocument.defaultView;
  for (let element: Element | null = host; element; element = element.parentElement) {
    const background = parseColor(view?.getComputedStyle(element).backgroundColor);
    if (background && background.alpha() >= 1) return background;
  }
  return undefined;
}

const LEGACY_HEX = /^[0-9a-f]{3}(?:[0-9a-f]{3})?$/i;
const NOT_A_COLOR = new Set([
  "",
  "transparent",
  "inherit",
  "initial",
  "unset",
  "revert",
  "currentcolor",
]);

function parseColor(value: string | null | undefined): ColorValue | undefined {
  const trimmed = value?.trim() ?? "";
  if (NOT_A_COLOR.has(trimmed.toLowerCase())) return undefined;
  try {
    // `bgcolor="ffffff"` is valid legacy HTML.
    return Color(LEGACY_HEX.test(trimmed) ? `#${trimmed}` : trimmed).rgb();
  } catch {
    return undefined;
  }
}

function isLightSurface(color: ColorValue) {
  return color.luminosity() > LIGHT_SURFACE_LUMINANCE;
}

/** Mirror a light surface into the dark range: white lands on the pane itself. */
function toDarkSurface(color: ColorValue, pane: ColorValue): ColorValue {
  const lightness = Math.min(
    pane.lightness() + (100 - color.lightness()),
    MAX_DARK_SURFACE_LIGHTNESS,
  );
  return Color.hsl(color.hue(), color.saturationl() * 0.6, lightness)
    .alpha(color.alpha())
    .rgb();
}

function composite(top: ColorValue, bottom: ColorValue): ColorValue {
  if (top.alpha() >= 1) return top;
  return bottom.mix(top.alpha(1), top.alpha()).rgb();
}

/** Keep the hue; move lightness away from the background until the text reads. */
function readableOn(text: ColorValue, background: ColorValue): ColorValue {
  if (text.contrast(background) >= MIN_TEXT_CONTRAST) return text;
  const lighter = Color("#fff").contrast(background) >= Color("#000").contrast(background);
  const own = text.lightness();
  // Start from the mirrored lightness so dark grey becomes light grey, not white.
  let lightness = lighter ? Math.max(own, 100 - own) : Math.min(own, 100 - own);
  for (; lightness >= 0 && lightness <= 100; lightness += lighter ? 4 : -4) {
    const candidate = text.lightness(lightness).rgb();
    if (candidate.contrast(background) >= MIN_TEXT_CONTRAST) return candidate;
  }
  return Color(lighter ? "#fff" : "#000").rgb();
}

function cssColor(color: ColorValue) {
  return color.alpha() < 1 ? color.rgb().round().string() : color.hex();
}
