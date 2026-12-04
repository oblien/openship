import assert from "node:assert/strict";
import { mkdir, copyFile, writeFile, rm } from "node:fs/promises";
import { createRequire } from "node:module";
import { dirname, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import sharp from "sharp";
import { APP_LOCALES } from "../../../packages/core/src/locale.ts";

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, "../../..");
const origin = process.env.SCREENSHOT_ORIGIN ?? "http://localhost:3012";
const routeDir = resolve(root, "apps/dashboard/src/app/mail-capture");
const output = process.env.SCREENSHOT_OUTPUT ?? resolve(root, "apps/web/public/screenshots");
const view = process.env.SCREENSHOT_VIEW ?? "admin";
assert(["admin", "overview"].includes(view), "Use the admin or overview mail view");
const managed = view === "overview";
const theme = managed ? "dim" : (process.env.SCREENSHOT_THEME ?? "light");
assert(managed || ["light", "dark"].includes(theme), "Use the light or dark self-hosted theme");
const filename = managed ? "mail-overview.webp" : theme === "dark" ? "mail-control-panel-dark.webp" : "mail-control-panel.webp";
const locales = process.env.SCREENSHOT_LOCALES?.split(",") ?? APP_LOCALES;
const require = createRequire(import.meta.url);
let playwrightModule = process.env.PLAYWRIGHT_MODULE;
if (!playwrightModule) {
  try { playwrightModule = require.resolve("playwright"); }
  catch { playwrightModule = require.resolve("playwright-core"); }
}
const { chromium } = await import(pathToFileURL(playwrightModule).href);
const domains = ["example.com", "studio.example.com", "shop.example.com"].map((domain, i) => ({
  domain, description: "", mailboxes: [4, 2, 3][i], aliases: [3, 1, 2][i],
  maxMailboxes: 0, maxAliases: 0, defaultQuotaMB: 2048, active: true,
  createdAt: "2026-01-10T10:00:00Z",
}));
const mailboxes = ["alex", "hello", "support", "billing"].map((localPart) => ({
  username: `${localPart}@example.com`, name: "", domain: "example.com",
  quotaMB: 2048, storagebasedirectory: "/var/vmail", storagenode: "vmail1",
  maildir: `example.com/${localPart}/`, active: true, isAdmin: false,
  isGlobalAdmin: false, isPlatform: false, createdAt: "2026-01-10T10:00:00Z",
  passwordLastChange: "2026-01-10T10:00:00Z",
}));
const serviceId = "managed-mail-preview";
const activity = [
  { username: "hello@example.com", messages: 86, accepted: 640 },
  { username: "support@example.com", messages: 124, accepted: 816 },
  { username: "studio@example.com", messages: 48, accepted: 358 },
  { username: "billing@example.com", messages: 32, accepted: 250 },
];
const messages = activity.reduce((sum, mailbox) => sum + mailbox.messages, 0);
const usedPeriod = activity.reduce((sum, mailbox) => sum + mailbox.accepted, 0);
const service = { id: serviceId, placement: "dedicated", webmailProjectId: "studio-mail",
  hostname: "imap.example.com", webmailUrl: "https://mail.example.com" };
const managedResponses = [
  [`services/${serviceId}`, { service, product: "dedicated", plan: "business", sendingConfigured: true,
    limits: { domains: 100, mailboxes: null, recipients: 75000, storageMB: 102400 } }],
  ["stats", { domains: { total: 1, active: 1 }, mailboxes: { total: activity.length, active: activity.length },
    messages, storageBytes: 248 * 1024 ** 2, aliases: { total: 2 },
    inbox: { total: messages, domains: [{ domain: "example.com", messages, mailboxes: activity }] } }],
  ["sending/usage", { usedPeriod, reservedPeriod: 0, policy: { period: 75000 } }],
  ["usage/senders", { canEdit: true, usage: {
    monthStart: "2026-12-01T00:00:00.000Z", resetAt: "2027-01-01T00:00:00.000Z",
    unattributed: { accepted: 0, pending: 0 },
    data: activity.map(({ username, accepted }) => ({ identity: username, accepted, pending: 0, monthlyCap: null })),
  } }],
];
let browser;
let ownsRoute = false;

try {
  await mkdir(routeDir);
  ownsRoute = true;
  await copyFile(resolve(here, "Preview.tsx"), resolve(routeDir, "Preview.tsx"));
  await writeFile(resolve(routeDir, "page.tsx"), `
    import { notFound } from "next/navigation";
    import Preview from "./Preview";
    export default function Page() {
      if (process.env.NODE_ENV !== "development") notFound();
      return <Preview managed={${managed}} />;
    }
  `, { flag: "wx" });
  browser = await chromium.launch();
  for (const locale of locales) {
    assert(APP_LOCALES.includes(locale), `Unsupported locale: ${locale}`);
    const context = await browser.newContext({
      viewport: managed ? { width: 1280, height: 740 } : { width: 1200, height: 820 }, deviceScaleFactor: 2,
      colorScheme: theme === "light" ? "light" : "dark", reducedMotion: "reduce", locale,
      timezoneId: "UTC", serviceWorkers: "block",
    });
    await context.addCookies([
      { name: "capture.session_token", value: "visual-fixture-only", url: origin },
      { name: "openship-theme", value: `${theme}:${theme}`, url: origin },
      { name: "openship-locale", value: locale, url: origin },
    ]);
    await context.addInitScript(({ language, theme }) => {
      localStorage.setItem("theme", theme);
      localStorage.setItem("openship-locale", language);
      localStorage.setItem("openship:mail:welcome-seen:mail-preview", "1");
      for (const domain of ["example.com", "studio.example.com", "shop.example.com"]) {
        localStorage.setItem(`openship:mail:reputation:mail-preview:${domain}`,
          JSON.stringify({ installedAt: 0, dismissed: true }));
      }
    }, { language: locale, theme });
    const unexpected = [];
    await context.route("**/*", async (route) => {
      const request = route.request();
      const url = new URL(request.url());
      if (!url.pathname.includes("/api/") && !url.pathname.startsWith("/health"))
        return route.continue();
      // No API request, including locale synchronization, reaches a real server.
      let body = null;
      const fixture = managed && managedResponses.find(([suffix]) => url.pathname.endsWith("/" + suffix));
      if (fixture) body = fixture[1];
      else if (url.pathname.endsWith("/domains")) body = { domains };
      else if (url.pathname.endsWith("/mailboxes")) body = { mailboxes };
      else if (url.pathname.endsWith("/domains-dns/pending")) body = { pending: [] };
      else if (url.pathname.endsWith("/auth/get-session")) body = { user: null, session: null };
      else if (url.pathname.endsWith("/settings/locale")) body = { locale };
      else if (url.pathname.endsWith("/containers/mail/apply/session")) body = null;
      else if (request.method() !== "OPTIONS") unexpected.push(`${request.method()} ${url.pathname}`);
      await route.fulfill({
        status: request.method() === "OPTIONS" ? 204 : 200,
        headers: {
          "content-type": "application/json", "access-control-allow-origin": origin,
          "access-control-allow-credentials": "true",
          "access-control-allow-methods": "GET, POST, OPTIONS",
          "access-control-allow-headers": request.headers()["access-control-request-headers"] ?? "content-type",
        },
        body: request.method() === "OPTIONS" ? "" : JSON.stringify(body),
      });
    });
    const page = await context.newPage();
    const errors = [];
    page.on("pageerror", (error) => errors.push(error.message));
    const query = managed ? `serviceId=${serviceId}&tab=overview` : "tab=mailboxes";
    await page.goto(`${origin}/mail-capture?${query}`, { waitUntil: "networkidle" });
    await page.getByText("hello@example.com", { exact: true }).waitFor().catch(async (error) => {
      console.error({ url: page.url(), errors, unexpected, text: (await page.locator("body").innerText()).slice(0, 4000) });
      throw error;
    });
    await page.evaluate(async () => {
      await document.fonts.ready;
      await Promise.all([...document.querySelectorAll("[data-mail-capture] img")].map(image => image.decode()));
    });
    await page.addStyleTag({ content: "nextjs-portal { display:none !important; }" });
    const frame = page.locator("[data-mail-capture]");
    const bounds = await frame.boundingBox();
    if (managed) {
      assert.equal(await frame.locator("li[aria-label*='@']").count(), activity.length);
      assert.equal(await frame.locator('[aria-busy="true"], [role="alert"]').count(), 0);
      assert(bounds && bounds.width === 1280 && bounds.height === 740, `Managed overview fits its frame (${bounds?.width} × ${bounds?.height})`);
    } else assert(bounds && bounds.width === 1200 && bounds.height === 760, "Mail panel fits its frame");
    assert.equal(await page.locator("html").getAttribute("lang"), locale);
    assert.equal(await page.locator("html").getAttribute("data-theme"), theme);
    assert.deepEqual(errors, []);
    assert.deepEqual(unexpected, []);
    await mkdir(resolve(output, locale), { recursive: true });
    await sharp(await frame.screenshot()).webp({ quality: 90 }).toFile(resolve(output, locale, filename));
    console.log(`${locale}: ${bounds.width} × ${bounds.height}`);
    await context.close();
  }
} finally {
  await browser?.close();
  if (ownsRoute) await rm(routeDir, { recursive: true, force: true });
}
