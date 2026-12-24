import { describe, expect, spyOn, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { createTranslator } from "next-intl";
import { APP_LOCALES } from "@repo/core/locale";
import { mailMonthlyCents, PRICING } from "@repo/core";
import {
  AGENTS_SUMMARY,
  AGENTS_TITLE,
  AGENT_QUESTIONS,
  AUTOMATIONS_INTRO,
  AGENT_WORKFLOWS,
  PROJECT_SETUP,
  MCP_CLIENTS,
  MCP_INTRO,
  MCP_SETUP,
  MCP_TITLE,
  SPECIALISTS,
  SPECIALISTS_INTRO,
  SPECIALISTS_TITLE,
} from "../src/lib/agents";
import {
  DEPLOYMENT_DESTINATIONS,
  CLOUD_TITLE,
  CLOUD_INTRO,
  getProvider,
  PROVIDER_DIRECTORY,
  providerPath,
  providerSlug,
} from "../src/lib/cloud-providers";
import { createCopy, messageKey } from "../src/i18n/copy";
import { FEATURES } from "../src/lib/features";
import { COMPARISONS, comparisonRows, comparisonName } from "../src/lib/comparisons";
import {
  CLOUD_DESCRIPTION,
  CLOUD_QUESTIONS,
  FREE_STATIC_HOSTING,
  HOME_QUESTIONS,
  PRODUCT_ADVANTAGES,
  PRODUCT_SUMMARY,
  PRODUCT_QUESTIONS,
  PROVIDER_QUESTIONS,
  CONTROL_PLANE_MODES,
} from "../src/lib/product";
import { PRODUCT_MARKDOWN_PATHS, productMarkdown } from "../src/lib/product-markdown";
import { SELF_HOSTED_COMPARISON_PATH } from "../src/lib/self-hosted-comparison";
import { GET } from "../src/app/product-raw/[locale]/[...slug]/route";
import robots from "../src/app/robots";

describe("public product content", () => {
  test("the client examples connect to the public OpenShip Cloud MCP endpoint", () => {
    const endpoint = "https://api.openship.io/api/mcp";
    const [claude, codex, cursor] = MCP_CLIENTS;
    expect(claude.code).toBe(`claude mcp add --transport http openship ${endpoint}`);
    expect(codex.code).toBe(`codex mcp add openship --url ${endpoint}\ncodex mcp login openship`);
    expect(JSON.parse(cursor.code)).toEqual({ mcpServers: { openship: { url: endpoint } } });
  });

  test("the directory features the four public clouds and a direct SSH destination", () => {
    expect(DEPLOYMENT_DESTINATIONS.map(({ id }) => id)).toEqual([
      "aws",
      "gcp",
      "azure",
      "cloudflare",
      "servers",
    ]);
    expect(DEPLOYMENT_DESTINATIONS.find(({ id }) => id === "servers")).toMatchObject({
      name: "Your servers",
      shortName: "VPS",
      guide: "/docs/guides/custom-servers",
    });
    expect(getProvider("unknown")).toBeUndefined();
    for (const provider of DEPLOYMENT_DESTINATIONS) {
      const guide = provider.guide.split("#")[0];
      expect(existsSync(new URL(`../content${guide}.mdx`, import.meta.url))).toBe(true);
      expect(getProvider(providerSlug(provider.id))).toBe(provider);
      expect(PRODUCT_MARKDOWN_PATHS).toContain(providerPath(provider.id));
      for (const { feature } of provider.highlights) {
        expect(FEATURES.some(({ slug }) => slug === feature)).toBe(true);
      }
      const services = [provider.runtime, ...provider.resources];
      for (const asset of [provider.logo, ...services.map(({ icon }) => icon)]) {
        expect(existsSync(new URL(`../public${asset}`, import.meta.url))).toBe(true);
      }
    }
  });

  test("agent workflows link to published guides and use local artwork", () => {
    for (const { guide, steps } of AGENT_WORKFLOWS) {
      const path = guide.href.split("#")[0];
      const article = path.startsWith("/blog/");
      const source = article ? path.replace("/blog/", "/resources/") : path;
      expect(existsSync(new URL(`../content${source}.mdx`, import.meta.url))).toBe(true);
      if (article) {
        expect(existsSync(new URL(`../public/screenshots${path}.png`, import.meta.url))).toBe(true);
      }
      for (const { logo } of steps) {
        expect(existsSync(new URL(`../public/provider-logos/${logo}.svg`, import.meta.url))).toBe(
          true,
        );
      }
    }
  });

  test("capabilities link to real feature pages and documented guides", () => {
    const slugs = new Set(FEATURES.map(({ slug }) => slug));
    expect(slugs.size).toBe(FEATURES.length);
    for (const advantage of Object.values(PRODUCT_ADVANTAGES))
      expect(slugs.has(advantage.feature)).toBe(true);
    for (const feature of FEATURES) {
      if (!feature.guide.startsWith("/docs/")) continue;
      const path = feature.guide.split("#")[0];
      expect(
        existsSync(new URL(`../content${path}.mdx`, import.meta.url)) ||
          existsSync(new URL(`../content${path}/index.mdx`, import.meta.url)),
      ).toBe(true);
    }
    expect(new Set(PRODUCT_MARKDOWN_PATHS).size).toBe(PRODUCT_MARKDOWN_PATHS.length);
  });

  for (const locale of APP_LOCALES) {
    test(`${locale} shares complete translated facts between HTML data and Markdown`, () => {
      const messages = JSON.parse(
        readFileSync(new URL(`../src/i18n/messages/${locale}.json`, import.meta.url), "utf8"),
      );
      const copy = createCopy(createTranslator({ locale, messages, namespace: "Copy" }));
      for (const path of ["/", "/features/static-sites-workers"]) {
        const offer = copy(FREE_STATIC_HOSTING.answer);
        expect(productMarkdown(path, copy, locale, false)).not.toContain(offer);
        expect(productMarkdown(path, copy, locale, true)).toContain(offer);
      }
      for (const item of COMPARISONS) {
        const label = copy("Free static hosting");
        const path = `/compare/${item.slug}`;
        expect(productMarkdown(path, copy, locale, false)).not.toContain(label);
        expect(productMarkdown(path, copy, locale, true)).toContain(label);
      }
      for (const label of ["OpenShip Cloud Free", copy("Free hosted static site"), copy("Which can host a static site for free?")]) {
        expect(productMarkdown(SELF_HOSTED_COMPARISON_PATH, copy, locale, false)).not.toContain(label);
        expect(productMarkdown(SELF_HOSTED_COMPARISON_PATH, copy, locale, true)).toContain(label);
      }
      const sources = [
        PRODUCT_SUMMARY,
        AGENTS_TITLE,
        AGENTS_SUMMARY,
        AUTOMATIONS_INTRO,
        MCP_TITLE,
        MCP_INTRO,
        MCP_SETUP,
        SPECIALISTS_TITLE,
        SPECIALISTS_INTRO,
        ...SPECIALISTS.flatMap((role) => [role.name, role.prompt]),
        PROJECT_SETUP.prompt,
        ...PROJECT_SETUP.settings.map(({ label }) => label),
        ...AGENT_WORKFLOWS.flatMap((item) => [
          item.title,
          item.guide.label,
          item.status,
          ...item.steps.map(({ task }) => task),
          item.finding,
          item.result,
        ]),
        ...AGENT_QUESTIONS.flatMap((item) => [item.question, item.answer]),
        CLOUD_TITLE,
        "Your servers",
        CLOUD_DESCRIPTION,
        CLOUD_INTRO,
        ...PROVIDER_DIRECTORY.map((card) => card.summary),
        ...DEPLOYMENT_DESTINATIONS.flatMap(
          ({ headline, summary, setup, title, options, description, highlights }) => [
            headline,
            ...highlights.flatMap((item) => [item.title, item.description]),
            summary,
            setup,
            title,
            options,
            description,
          ],
        ),
        "Platform features",
        "About OpenShip",
        "Move to OpenShip",
        "Customer support",
        ...CONTROL_PLANE_MODES.flatMap((item) => [item.title, item.description]),
        ...Object.values(PRODUCT_ADVANTAGES).flatMap((item) => [item.title, item.description]),
        ...[...PRODUCT_QUESTIONS, ...CLOUD_QUESTIONS, ...HOME_QUESTIONS].flatMap((item) => [
          item.question,
          item.answer,
        ]),
        ...FEATURES.flatMap((item) => [
          item.title,
          item.tagline,
          item.summary,
          ...item.body,
          ...(item.availability ? [item.availability] : []),
          ...item.highlights.flatMap((h) => [h.title, h.desc]),
        ]),
        ...COMPARISONS.flatMap((item) => [
          item.summary,
          item.reason,
          ...comparisonRows(item, true).flatMap((row) => [row.label, row.ours, row.theirs]),
        ]),
      ];
      for (const source of sources) expect(messages.Copy[messageKey(source)]).toBeTruthy();
      for (const path of PRODUCT_MARKDOWN_PATHS) {
        const text = productMarkdown(path, copy, locale, true)!;
        expect(text.startsWith("# ")).toBe(true);
        expect(text).not.toContain("undefined");
        expect(text).not.toContain("{name}");
      }
      expect(productMarkdown("/features", copy, locale)).toContain(copy(PRODUCT_SUMMARY));
      const agents = productMarkdown("/agents", copy, locale)!;
      expect(agents).toContain(copy(AGENTS_SUMMARY));
      for (const client of MCP_CLIENTS) expect(agents).toContain(client.code);
      expect(agents).toContain(copy(PROJECT_SETUP.prompt));
      for (const setting of PROJECT_SETUP.settings) expect(agents).toContain(setting.value);
      for (const workflow of AGENT_WORKFLOWS) {
        expect(agents).toContain(copy(workflow.finding));
        expect(agents).toContain(workflow.guide.href);
      }
      for (const specialist of SPECIALISTS) expect(agents).toContain(copy(specialist.prompt));
      expect(agents).toContain("https://openship.io/docs/mcp");
      const directory = productMarkdown("/cloud-providers", copy, locale)!;
      expect(directory).toContain(`## ${copy("Your servers")}`);
      expect(directory).toContain(copy(CLOUD_INTRO));
      expect(directory).not.toContain("Linux VPS");
      const cards = PROVIDER_DIRECTORY;
      expect(cards).toHaveLength(6);
      expect(cards.find(({ id }) => id === "openship-cloud")?.href).toBe("/deployments");
      expect(cards.find(({ id }) => id === "servers")?.stack.map(({ name }) => name)).toEqual([
        "Next.js",
        "Node.js",
        "PostgreSQL",
        "Redis",
      ]);
      for (const card of cards) {
        expect(directory).toContain(copy(card.summary));
        expect(directory).toContain(card.href);
        expect(directory).toContain(card.guide);
      }
      for (const provider of DEPLOYMENT_DESTINATIONS) {
        const page = productMarkdown(providerPath(provider.id), copy, locale)!;
        expect(page).toContain(copy(provider.headline));
        expect(page).toContain(copy(provider.summary));
        expect(page).toContain(copy(provider.setup));
        expect(page).toContain(provider.guide);
        for (const { answer } of PROVIDER_QUESTIONS[provider.id]) {
          expect(page).toContain(copy(answer));
        }
        for (const { title, description, feature } of provider.highlights) {
          expect(page).toContain(copy(title));
          expect(page).toContain(copy(description));
          expect(page).toContain(`/features/${feature}`);
        }
      }
      for (const { answer } of HOME_QUESTIONS) {
        expect(productMarkdown("/", copy, locale, true)).toContain(copy(answer));
      }
      for (const item of COMPARISONS) {
        const text = productMarkdown(`/compare/${item.slug}`, copy, locale, true)!;
        expect(text).toContain(copy(item.reason));
        if (item.slug === "vercel") {
          const number = new Intl.NumberFormat(locale);
          expect(text).toContain(number.format(mailMonthlyCents("solo", "sending") / 100));
          expect(text).toContain(number.format(PRICING.mail.plans.solo.recipients));
          expect(text).not.toMatch(/\{(?:price|sends)\b/);
          expect(text).toContain("https://openship.io/docs/api/mail#sending-limits");
        }
        expect(text.indexOf(copy("Why choose OpenShip"))).toBeLessThan(
          text.indexOf(copy("Where {name} fits", { name: comparisonName(item, copy) })),
        );
        if (item.choose) {
          const answer = text.indexOf(copy(item.choose.provider));
          expect(answer).toBeGreaterThan(0);
          expect(answer).toBeLessThan(text.indexOf(copy("Why choose OpenShip")));
          expect(text).toContain(copy(item.choose.openship));
          expect(text).toContain(copy(item.choose.both));
        }
      }
    });
  }

  test("the Markdown handler rejects unknown locales, paths and traversal", async () => {
    for (const params of [
      { locale: "xx", slug: ["features"] },
      { locale: "en", slug: ["features", "unknown"] },
      { locale: "en", slug: ["cloud-providers", "unknown"] },
      { locale: "en", slug: ["..", "..", ".env"] },
    ]) {
      const response = await GET(new Request("https://openship.io/features.md"), {
        params: Promise.resolve(params),
      });
      expect(response.status).toBe(404);
      expect(response.headers.get("x-robots-tag")).toBe("noindex");
    }
    const catalog = spyOn(globalThis, "fetch").mockResolvedValue(Response.json({ data: {
      provider: "oblien", locale: "ar", annual: { enabled: false, monthsFree: 0 }, ui: {}, plans: [],
    } }));
    const response = await GET(new Request("https://openship.io/ar/compare/dokploy.md"), {
      params: Promise.resolve({ locale: "ar", slug: ["compare", "dokploy"] }),
    }).finally(() => catalog.mockRestore());
    expect(response.headers.get("content-type")).toContain("text/markdown");
    expect(response.headers.get("content-language")).toBe("ar");
    expect(response.headers.get("link")).toContain(
      '<https://openship.io/ar/compare/dokploy>; rel="canonical"',
    );
  });

  test("search and LLM crawlers can fetch public rendering assets under one policy", () => {
    const rules = robots().rules;
    expect(Array.isArray(rules)).toBe(true);
    expect(rules).toHaveLength(1);
    const rule = Array.isArray(rules) ? rules[0] : rules;
    expect(rule.userAgent).toBe("*");
    expect(rule.allow).toBe("/");
    expect(rule.disallow).not.toContain("/_next/");
    expect(rule.disallow).toContain("/api/");
  });
});
