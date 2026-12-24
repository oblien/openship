import { afterEach, describe, expect, it } from "bun:test";
import { Window, type Element as TestElement } from "happy-dom";
import Color from "color";
import { sanitizeMailHtml, blockRemoteContent } from "../../server/src/lib/sanitize";
import { renderSanitizedMailHtml } from "./mail-html";

let browser: Window | undefined;

afterEach(async () => {
  await browser?.happyDOM.close();
});

const DARK_PANE = "#1A1A1A";
const DARK_TEXT = "#FAFAFA";

function render(
  html: string,
  theme: "light" | "dark",
  attachments?: Parameters<typeof renderSanitizedMailHtml>[3],
) {
  browser = new Window();
  browser.document.body.style.cssText =
    theme === "dark"
      ? `color:${DARK_TEXT};background:${DARK_PANE};color-scheme:dark`
      : "color:#111;background:#fff;color-scheme:light";
  const host = browser.document.createElement("div");
  browser.document.body.append(host);
  const root = host.attachShadow({ mode: "open" });
  renderSanitizedMailHtml(
    root as unknown as ShadowRoot,
    blockRemoteContent(sanitizeMailHtml(html)).html,
    theme,
    attachments,
  );
  const computed = (element: TestElement) => browser!.getComputedStyle(element);
  return {
    root,
    style: (element: TestElement) => {
      const { color, backgroundColor, colorScheme } = computed(element);
      return {
        color: color ? Color(color).hex() : "",
        backgroundColor: backgroundColor ? Color(backgroundColor).hex() : "",
        colorScheme,
      };
    },
    /** Contrast of an element's text against the nearest painted background. */
    contrast: (element: TestElement) => {
      let surface: TestElement | null = element;
      let background = Color(theme === "dark" ? DARK_PANE : "#fff");
      while (surface && surface.getRootNode() === root) {
        const value = computed(surface).backgroundColor;
        if (value && Color(value).alpha() > 0) {
          background = Color(value);
          break;
        }
        surface = surface.parentElement;
      }
      return Color(computed(element).color).contrast(background);
    },
  };
}

it("previews embedded banners and linked icons by content ID without loading remote images", () => {
  const { root } = render(
    '<img width="600" src="cid:hero@mail" style="width:100%;height:auto">' +
      '<a href="https://example.test"><img width="28" height="28" src="cid:social@mail"></a>' +
      '<img src="https://example.test/pixel"><img src="cid:doc"><img src="cid:missing">',
    "light",
    [
      { contentId: "social@mail", type: "image/png", base64: "aWNvbg==" },
      { contentId: "hero@mail", type: "image/jpeg", base64: "YmFubmVy" },
      { contentId: "doc", type: "text/html", base64: "ZG9j" },
    ],
  );
  const [banner, icon, remote, doc, missing] = root.querySelectorAll("img");
  expect(banner.getAttribute("src")).toBe("data:image/jpeg;base64,YmFubmVy");
  expect(banner.style.width).toBe("100%");
  expect(icon.getAttribute("src")).toBe("data:image/png;base64,aWNvbg==");
  expect(icon.getAttribute("width")).toBe("28");
  expect(icon.parentElement?.getAttribute("href")).toBe("https://example.test");
  expect(remote.getAttribute("src")).toStartWith("data:image/gif;");
  expect(doc.getAttribute("src")).toBe("cid:doc");
  expect(missing.getAttribute("src")).toBe("cid:missing");
});

const SUPPORT_EMAIL =
  '<table style="background:#fff;border:1px solid #e5e7eb"><tr><td><h1>Openship Support</h1>' +
  '<p style="color:#374151">New support request</p></td></tr></table>';

const DARK_EMAIL =
  '<html><body style="color:#eee;background:#222"><h1>Dark message</h1>' +
  '<a href="https://example.com" style="color:#fff;background:#000">Read more</a></body></html>';

describe("light webmail keeps the message on its own white paper", () => {
  it("keeps inherited headings readable on a white card", () => {
    const { root, style } = render(SUPPORT_EMAIL, "light");
    expect(style(root.querySelector("h1")!).color).toBe("#1A1A1A");
    expect(style(root.querySelector("p")!).color).toBe("#374151");
    expect(style(root.querySelector("table")!).backgroundColor).toBe("#FFFFFF");
    expect(style(root.querySelector(".mail-document")!).colorScheme).toBe("only light");
  });

  it("preserves a sender's dark document and inline button colors", () => {
    const { root, style } = render(DARK_EMAIL, "light");
    const heading = root.querySelector("h1")!;
    expect(style(heading).color).toBe("#EEEEEE");
    expect(style(heading.parentElement!).backgroundColor).toBe("#222222");
    expect(style(root.querySelector("a")!).color).toBe("#FFFFFF");
    expect(style(root.querySelector("a")!).backgroundColor).toBe("#000000");
  });

  it("pairs unstyled text with its own canvas", () => {
    const { root, style } = render("<p>Hello</p>", "light");
    expect(style(root.querySelector("p")!).color).toBe("#1A1A1A");
    expect(style(root.querySelector(".mail-document")!).backgroundColor).toBe("#FFFFFF");
  });
});

describe("dark webmail shows the message in the read pane's colors", () => {
  it("renders unstyled text in the pane's text color with no white canvas", () => {
    const { root, style } = render("<p>Hello</p>", "dark");
    const document = root.querySelector(".mail-document")!;
    expect(style(root.querySelector("p")!).color).toBe(DARK_TEXT);
    expect(
      Color(browser!.getComputedStyle(document).backgroundColor || "transparent").alpha(),
    ).toBe(0);
    expect(style(document).colorScheme).toBe("only dark");
  });

  it("re-tones a white card and its dark text instead of showing white on white", () => {
    const { root, style, contrast } = render(SUPPORT_EMAIL, "dark");
    const table = root.querySelector("table")!;
    expect(Color(style(table).backgroundColor).luminosity()).toBeLessThan(0.05);
    expect(Color(browser!.getComputedStyle(table).borderTopColor).luminosity()).toBeLessThan(0.1);
    expect(contrast(root.querySelector("h1")!)).toBeGreaterThanOrEqual(4.5);
    const paragraph = root.querySelector("p")!;
    expect(contrast(paragraph)).toBeGreaterThanOrEqual(4.5);
    // Secondary text stays a muted grey rather than turning into the heading color.
    expect(Color(style(paragraph).color).luminosity()).toBeLessThan(
      Color(style(root.querySelector("h1")!).color).luminosity(),
    );
  });

  it("re-tones legacy bgcolor attributes", () => {
    const { root, style, contrast } = render(
      '<table bgcolor="ffffff"><tr><td style="color:#111">Legacy table</td></tr></table>',
      "dark",
    );
    expect(Color(style(root.querySelector("table")!).backgroundColor).luminosity()).toBeLessThan(
      0.05,
    );
    expect(contrast(root.querySelector("td")!)).toBeGreaterThanOrEqual(4.5);
  });

  it("keeps a sender's dark document and inline button colors", () => {
    const { root, style } = render(DARK_EMAIL, "dark");
    const heading = root.querySelector("h1")!;
    expect(style(heading).color).toBe("#EEEEEE");
    expect(style(heading.parentElement!).backgroundColor).toBe("#222222");
    expect(style(root.querySelector("a")!).color).toBe("#FFFFFF");
    expect(style(root.querySelector("a")!).backgroundColor).toBe("#000000");
  });

  it("keeps saturated brand buttons as they are", () => {
    const { root, style } = render(
      '<a href="https://example.com" style="color:#fff;background:#437dfb">Open</a>',
      "dark",
    );
    expect(style(root.querySelector("a")!).color).toBe("#FFFFFF");
    expect(style(root.querySelector("a")!).backgroundColor).toBe("#437DFB");
  });

  it("brightens dark link colors without changing their hue", () => {
    const { root, style, contrast } = render(
      '<p>Visit <a href="https://example.com" style="color:#1d4ed8">our site</a></p>',
      "dark",
    );
    const link = root.querySelector("a")!;
    expect(contrast(link)).toBeGreaterThanOrEqual(4.5);
    expect(Math.abs(Color(style(link).color).hue() - Color("#1d4ed8").hue())).toBeLessThan(2);
  });

  it("leaves text on gradient backgrounds alone", () => {
    const { root, style } = render(
      '<div style="background-image:linear-gradient(#fff,#eee)"><p style="color:#111">On a gradient</p></div>',
      "dark",
    );
    expect(style(root.querySelector("p")!).color).toBe("#111111");
  });
});

it("replaces the previous message without accumulating wrappers or styles", () => {
  const { root } = render("<h1>Previous</h1>", "dark");
  renderSanitizedMailHtml(root as unknown as ShadowRoot, "<p>Next</p>", "dark");
  expect(root.querySelectorAll("style")).toHaveLength(1);
  expect(root.querySelectorAll(".mail-document")).toHaveLength(1);
  expect(root.textContent).not.toContain("Previous");
  expect(root.querySelector("p")!.textContent).toBe("Next");
});
