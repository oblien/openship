// Run after `bun run --cwd apps/web build`. Check the actual HTML crawlers receive,
// including dynamic pages, and fetch each distinct preview image from the local build.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { readFile, readdir } from "node:fs/promises";
import { createRequire } from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";

const webRoot = new URL("../apps/web/", import.meta.url);
const requireWeb = createRequire(new URL("package.json", webRoot));
const { parseFragment } = await import(pathToFileURL(requireWeb.resolve("parse5")).href);
const readJson = async (path) => JSON.parse(await readFile(new URL(path, webRoot), "utf8"));
const appRoutes = await readJson(".next/app-path-routes-manifest.json");
const prerender = await readJson(".next/prerender-manifest.json");
// Verify the framework actually persists immutable release dates inside the catalog cache.
// Unit tests alone cannot catch Next bypassing nested fetch revalidation hints.
const cachedDates = [];
for (const file of await readdir(new URL(".next/cache/fetch-cache/", webRoot), {
  withFileTypes: true,
})) {
  if (!file.isFile()) continue;
  const entry = await readJson(`.next/cache/fetch-cache/${file.name}`);
  if (
    /^https:\/\/api.github.com\/repos\/oblien\/openship\/commits\/[a-f0-9]{40}$/.test(
      entry.data?.url,
    )
  ) {
    assert(
      entry.revalidate >= 31_536_000,
      "Release dates should not be refreshed with the catalog",
    );
    cachedDates.push(entry.data.url);
  }
}
assert(cachedDates.length > 0, "Production build must cache immutable release date lookups");
const pageRoutes = Object.entries(appRoutes)
  .filter(([file, route]) => file.endsWith("/page") && !route.startsWith("/_"))
  .map(([, route]) => route);
const locales = ["en", "ar", "es", "fr", "de", "pt", "ja", "zh", "tr", "ru"];
const { localized } = await readJson("src/i18n/paths.json");
const translatedSections = new Set(["", ...localized]);
function publicPath(route) {
  const [, locale, ...rest] = route.split("/");
  if (!locales.includes(locale)) return route;
  const path = rest.join("/");
  if (locale === "en") return `/${path}`;
  if (!translatedSections.has(rest[0] ?? "")) return null;
  return route;
}
const paths = new Set(pageRoutes.filter((route) => !route.includes("[")));
for (const route of pageRoutes.filter((route) => route.includes("[locale]"))) {
  for (const locale of locales) {
    const example = route.replace("[locale]", locale);
    if (!example.includes("[")) {
      const path = publicPath(example);
      if (path) paths.add(path);
    }
  }
}
for (const [route, entry] of Object.entries(prerender.routes)) {
  if (pageRoutes.includes(entry.srcRoute ?? route)) {
    const path = publicPath(route);
    if (path) paths.add(path);
  }
}
for (const route of pageRoutes.filter((route) => route.includes("["))) {
  if (!route.replace("[locale]", "en").includes("[")) continue;
  assert(
    Object.values(prerender.routes).some((entry) => entry.srcRoute === route),
    `No rendered examples for ${route}`,
  );
}
paths.add("/blog?category=engineering");
paths.add("/blog?q=postgresql");
paths.add("/deploy?repo=https%3A%2F%2Fgithub.com%2Foblien%2Fopenship-badge-demo");
paths.add("/deploy?app=ghost");

const server = spawn(
  process.execPath,
  [requireWeb.resolve("next/dist/bin/next"), "start", "--hostname", "127.0.0.1", "--port", "0"],
  {
    cwd: fileURLToPath(webRoot),
    env: { ...process.env, NODE_ENV: "production" },
    stdio: ["ignore", "pipe", "pipe"],
  },
);
let output = "";
for (const stream of [server.stdout, server.stderr]) {
  stream.on("data", (chunk) => {
    output = (output + chunk).slice(-16000);
  });
}

async function request(origin, path, followRedirect = false) {
  const response = await fetch(new URL(path, origin), {
    headers: { "User-Agent": "Twitterbot/1.0" },
    redirect: followRedirect ? "follow" : "manual",
    signal: AbortSignal.timeout(30_000),
  });
  assert.equal(response.status, 200, `${path}: HTTP ${response.status}`);
  assert.equal(new URL(response.url).origin, origin, `${path}: local response origin`);
  return response;
}

function metaTags(html) {
  // Next emits quoted, HTML-escaped attributes. Inspect the head, not serialized
  // React data or metadata streamed into the body after a crawler has stopped reading.
  const head = html.match(/<head>([\s\S]*?)<\/head>/i)?.[1];
  assert(head, "Missing document head");
  const result = new Map();
  for (const node of parseFragment(head).childNodes) {
    if (node.tagName !== "meta") continue;
    const attributes = Object.fromEntries(node.attrs.map(({ name, value }) => [name, value]));
    const key = attributes.property ?? attributes.name;
    if (key) result.set(key, attributes.content);
  }
  return result;
}

// Walk the actual response DOM. Text serialized inside React scripts or inert
// templates cannot satisfy the checks for pre-rendered panels and links.
function* elements(root) {
  for (const node of root.childNodes ?? []) {
    if (!node.tagName || ["script", "style", "template", "noscript"].includes(node.tagName))
      continue;
    yield node;
    yield* elements(node);
  }
}

const attr = (node, key) => node.attrs.find(({ name }) => name === key)?.value;

function pageNavigation(nodes, path) {
  const page = new URL(path, "https://openship.io");
  const ids = new Set();
  const links = new Set();
  for (const node of nodes) {
    const id = attr(node, "id");
    if (id) ids.add(id);
    if (node.tagName !== "a") continue;
    const href = attr(node, "href");
    if (!href) continue;
    const url = new URL(href, page);
    if (url.origin === page.origin) links.add(url.pathname + url.hash);
  }
  return { ids, links };
}

// Follow links in the initial HTML, without using the sitemap as a source of links.
function verifyNavigation(navigation, listed) {
  const reached = new Set(["/"]);
  for (const path of reached) {
    const page = navigation.get(path);
    assert(page, `${path}: missing HTML`);
    for (const href of page.links) {
      const [target, hash] = href.split("#", 2);
      if (!listed.has(target)) continue;
      if (hash) {
        assert(
          navigation.get(target)?.ids.has(decodeURIComponent(hash)),
          `${path}: missing ${href}`,
        );
      }
      reached.add(target);
    }
  }
  const missing = [...listed].filter((path) => !reached.has(path));
  assert.equal(
    missing.length,
    0,
    `Unreachable from the home page: ${missing.slice(0, 10).join(", ")}`,
  );
}

function verifyLandingPanels(nodes, path, localPath) {
  const byId = new Map(nodes.map((node) => [attr(node, "id"), node]));
  const groups = [];
  if (localPath === "/") {
    groups.push(
      "deploy-branch",
      "cloud-provider",
      "agent-task",
      "app-template",
      "mail-view",
      "compare",
    );
    const repo = nodes.find((node) => attr(node, "class")?.split(" ").includes("cp-repo"));
    assert(repo, `${path}: missing deployment preview`);
    for (const provider of ["github", "gitlab"]) {
      assert(
        [...elements(repo)].some((node) => attr(node, "data-provider") === provider),
        `${path}: missing ${provider} logo in deployment preview`,
      );
    }
  } else if (localPath === "/agents") {
    groups.push("incident", "mcp-client");
  } else {
    const pricing = localPath === "/pricing";
    if (!pricing) {
      groups.push("mail-assistant-example", "mail-alert-mode");
      const agents = byId.get("mail-mcp");
      assert(agents, `${path}: missing mail MCP section`);
      assert(
        [...elements(agents)].some((node) =>
          attr(node, "href")?.endsWith("/docs/guides/email-webmail/ai-agents"),
        ),
        `${path}: missing agent setup guide`,
      );
    }
    const section = byId.get(pricing ? "email-plans" : "mail-pricing");
    assert(section, `${path}: missing mail pricing section`);
    // The pricing service can be offline at build time. That state must still
    // have a usable route to plans without publishing stale prices.
    const fallback = [...elements(section)].find((node) => attr(node, "role") === "status");
    if (fallback) {
      assert(
        [...elements(fallback)].some((node) => attr(node, "href")?.includes("/billing/plans")),
      );
    } else {
      groups.push("mail-product");
    }
  }
  for (const group of groups) {
    const choices = nodes.filter(
      (node) => node.tagName === "input" && attr(node, "name") === group,
    );
    assert(choices.length > 1, `${path}: missing ${group} choices`);
    assert.equal(
      choices.filter((node) => attr(node, "checked") != null).length,
      1,
      `${path}: ${group} default`,
    );
    for (const choice of choices) {
      const value = attr(choice, "value");
      const label = `${path}: ${group} ${value}`;
      const panelId = attr(choice, "aria-controls");
      const panel = panelId && byId.get(panelId);
      assert(panel, `${label}: missing panel`);
      const content = [...elements(panel)];
      const links = content
        .filter((node) => node.tagName === "a")
        .map((node) => attr(node, "href"));
      if (group === "mail-assistant-example" || group === "agent-task") {
        assert.equal(
          content.filter((node) => node.tagName === "p").length,
          2,
          `${label}: prompt and reply`,
        );
      } else if (group === "incident") {
        assert(
          content.some((node) => node.tagName === "article"),
          `${label}: result`,
        );
      } else if (group === "mcp-client") {
        assert(
          content.some((node) => node.tagName === "code"),
          `${label}: setup snippet`,
        );
      } else if (group === "mail-view" && value !== "api") {
        assert(
          content.some((node) => node.tagName === "img" && attr(node, "alt")),
          label,
        );
      } else {
        assert(links.length && links.every(Boolean), `${label}: missing links`);
      }
      if (group === "compare") {
        assert(
          links.some((href) => href.endsWith(`/compare/${value}#sources`)),
          label,
        );
      }
      if (group === "app-template") {
        assert(
          links.some((href) => href.endsWith(`/apps/${value}`)),
          label,
        );
      }
      if (group === "mail-alert-mode") {
        assert.equal(
          content.filter((node) => node.tagName === "li").length,
          value === "server" ? 7 : 4,
          label,
        );
      }
      if (group === "mail-product") {
        for (const href of links) {
          const query = new URL(href).searchParams;
          assert.equal(query.get("mailProduct"), value, label);
          assert(query.has("mailPlan"), label);
          assert.equal(query.has("storageGB"), value === "dedicated", label);
        }
      }
    }
  }
}

function structuredData(html) {
  return Array.from(
    html.matchAll(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/g),
    ([, json]) => JSON.parse(json),
  );
}

// A visitor or crawler should be able to find other languages from the original HTML.
function verifyLanguageLinks(nodes, localPath) {
  const links = nodes.filter((node) => node.tagName === "a" && attr(node, "hreflang"));
  for (const language of locales) {
    const target =
      language === "en" ? localPath : `/${language}${localPath === "/" ? "" : localPath}`;
    assert(
      links.some((node) => attr(node, "hreflang") === language && attr(node, "href") === target),
      `${localPath}: missing language link to ${target}`,
    );
  }
}

async function verifyBlog(origin, path, locale, nodes, tags, schema) {
  const prefix = locale === "en" ? "" : `/${locale}`;
  const index = `${prefix}/blog`;
  verifyLanguageLinks(nodes, path.slice(prefix.length));
  const canonical = `https://openship.io${path}`;
  const links = nodes.filter(
    (node) => node.tagName === "link" && attr(node, "rel") === "alternate",
  );
  const alternate = (type) =>
    attr(links.find((node) => attr(node, "type") === type) ?? { attrs: [] }, "href");
  assert.equal(alternate("application/rss+xml"), `https://openship.io${index}/rss.xml`, path);
  if (path === index) {
    const blog = schema.find((item) => item["@type"] === "Blog");
    assert.equal(blog?.url, canonical, path);
    const anchors = new Set(
      nodes.filter((node) => node.tagName === "a").map((node) => attr(node, "href")),
    );
    const feed = await (await request(origin, `${index}/rss.xml`)).text();
    const articles = [...paths].filter((url) => url.startsWith(index + "/"));
    assert(articles.length > 0, path);
    assert.deepEqual(
      new Set(blog.blogPost.map((item) => new URL(item.url).pathname)),
      new Set(articles),
      path,
    );
    for (const article of articles) {
      assert(anchors.has(article), `${path}: missing article link to ${article}`);
      assert(
        feed.includes(`<link>https://openship.io${article}</link>`),
        `${article}: missing from RSS`,
      );
    }
    return;
  }

  const post = schema.find((item) => item["@type"] === "BlogPosting");
  assert.equal(post?.url, canonical, path);
  assert.equal(post.inLanguage, locale, path);
  assert.equal(post.image, tags.get("og:image"), path);
  const screenshot = "/screenshots" + path.slice(prefix.length) + ".png";
  const fullSize = nodes.find((node) => node.tagName === "a" && attr(node, "href") === screenshot);
  assert(fullSize, `${path}: missing full-size screenshot`);
  const image = [...elements(fullSize)].find((node) => node.tagName === "img");
  assert(image && attr(image, "alt")?.trim(), `${path}: missing screenshot description`);
  const src = new URL(attr(image, "src"), origin);
  assert.equal(src.searchParams.get("url") ?? src.pathname, screenshot, path);
  if (locale === "en") {
    const response = await request(origin, screenshot);
    assert.match(response.headers.get("content-type") ?? "", /image\/png/, screenshot);
    const png = Buffer.from(await response.arrayBuffer());
    assert(png.readUInt32BE(16) > 600, `${screenshot}: too small to inspect`);
  }
  assert.equal(alternate("text/markdown"), canonical + ".md", path);
  const markdown = await request(origin, path + ".md");
  assert.equal(markdown.headers.get("content-language"), locale, path);
  assert.match(markdown.headers.get("content-type") ?? "", /text\/markdown/);
  assert(markdown.headers.get("link")?.includes(`<${canonical}>; rel="canonical"`), path);
  const body = await markdown.text();
  assert(body.startsWith(`# ${post.headline}\nURL: ${canonical}\n`), path);
  assert(
    nodes.some(
      (node) =>
        node.tagName === "article" && [...elements(node)].some((child) => child.tagName === "p"),
    ),
    `${path}: missing rendered article`,
  );
}

// Verify the published URLs and rendered copy, independently of the source catalogs.
async function verifyProductOverview(origin, path, locale, localPath, schema, nodes) {
  const home = localPath === "/";
  const provider = localPath.startsWith("/cloud-providers/");
  const prefix = locale === "en" ? "" : `/${locale}`;
  const markdownPath = home ? `${prefix}/index.md` : `${path}.md`;
  const canonical = `https://openship.io${path}`;
  const links = nodes.filter((node) => node.tagName === "link");
  const alternate = links.find(
    (node) => attr(node, "rel") === "alternate" && attr(node, "type") === "text/markdown",
  );
  assert(alternate, `${path}: Markdown alternate`);
  assert.equal(attr(alternate, "href"), `https://openship.io${markdownPath}`);
  const response = await request(origin, markdownPath);
  assert.match(response.headers.get("content-type") ?? "", /text\/markdown/);
  assert.equal(response.headers.get("content-language"), locale);
  assert(response.headers.get("link")?.includes(`<${canonical}>; rel="canonical"`), markdownPath);
  const markdown = await response.text();
  const text = (node) => node.value ?? (node.childNodes ?? []).map(text).join("");
  const questions = nodes.find((node) => attr(node, "id") === "platform-questions");
  assert(questions, `${path}: missing common questions`);
  const answers = [...elements(questions)].filter((node) => node.tagName === "details");
  assert(answers.length > 0, path);
  for (const answer of answers) {
    const body = [...elements(answer)].find((node) => node.tagName === "p");
    assert(
      body && text(body).trim() && markdown.includes(text(body)),
      `${path}: missing Markdown answer`,
    );
  }

  const type = home
    ? "SoftwareApplication"
    : localPath === "/cloud-providers"
      ? "CollectionPage"
      : "WebPage";
  const entity = schema.find((item) => item["@type"] === type);
  assert(entity, `${path}: missing structured data`);
  assert.equal(entity.url, canonical);
  assert.equal(entity.inLanguage, locale);
  if (provider || localPath === "/agents") {
    if (provider) {
      const heading = nodes.find((node) => node.tagName === "h1");
      assert(heading && text(heading) === entity.name, `${path}: provider heading`);
    }
    assert(markdown.startsWith(`# ${entity.name}\n`), markdownPath);
    assert(markdown.includes(entity.description), markdownPath);
    return;
  }
  if (home) {
    for (const dest of ["/cloud-providers", "/agents", "/agents#mcp"]) {
      assert(
        nodes.some((node) => node.tagName === "a" && attr(node, "href") === prefix + dest),
        path,
      );
    }
    return;
  }
  const providers = nodes.filter(
    (node) => node.tagName === "article" && attr(node, "data-provider"),
  );
  const entries = entity.mainEntity.itemListElement;
  assert(providers.length > 0, `${path}: missing providers`);
  assert.equal(providers.length, entries.length);
  providers.forEach((node, index) => {
    const entry = entries[index];
    const hash = "#" + attr(node, "id");
    const detailPath = new URL(entry.url).pathname;
    assert.equal(entry.url, `https://openship.io${detailPath}`);
    assert(paths.has(detailPath), `${path}: missing provider page ${detailPath}`);
    assert(
      detailPath.startsWith(`${prefix}/cloud-providers/`) || detailPath === `${prefix}/deployments`,
      `${path}: invalid provider destination ${detailPath}`,
    );
    assert(
      [...elements(node)].some((item) => item.tagName === "a" && attr(item, "href") === detailPath),
      `${path}: missing provider link to ${detailPath}`,
    );
    assert(markdown.includes(entry.url), `${markdownPath}: missing ${entry.url}`);
    assert(
      nodes.some((node) => node.tagName === "a" && attr(node, "href") === hash),
      entry.url,
    );
    assert(text(node).includes(entry.name) && text(node).includes(entry.description), entry.url);
    assert(markdown.includes(entry.description), markdownPath);
  });
}

async function each(items, work) {
  const queue = [...items];
  const failures = [];
  await Promise.all(
    Array.from({ length: 4 }, async () => {
      while (queue.length) {
        const item = queue.shift();
        try {
          await work(item);
        } catch (error) {
          failures.push(new Error(`${item}: ${error.message}`, { cause: error }));
        }
      }
    }),
  );
  if (failures.length)
    throw new AggregateError(failures, failures.map((error) => error.message).join("\n"));
}

try {
  const origin = await new Promise((resolve, reject) => {
    const timeout = setTimeout(() => reject(new Error(`Next did not start:\n${output}`)), 30_000);
    server.once("error", (error) => {
      clearTimeout(timeout);
      reject(error);
    });
    server.once("exit", (code) => {
      clearTimeout(timeout);
      reject(new Error(`Next exited (${code}):\n${output}`));
    });
    server.stdout.on("data", () => {
      const url = output.match(/http:\/\/127\.0\.0\.1:\d+/)?.[0];
      if (url && output.includes("Ready in")) {
        clearTimeout(timeout);
        resolve(url);
      }
    });
  });
  const images = new Set();
  const pages = new Map();
  const indexable = new Set();
  const navigation = new Map();
  const docs = new Set();
  const missing = await fetch(new URL("/not-an-openship-locale", origin), {
    redirect: "manual",
    signal: AbortSignal.timeout(30_000),
  });
  assert.equal(missing.status, 404, "Unknown homepage locale");
  assert(
    [...elements(parseFragment(await missing.text()))].some((node) => node.tagName === "h1"),
    "The 404 page must be readable before JavaScript runs",
  );
  await each([...paths].sort(), async (path) => {
    const response = await request(origin, path);
    assert.match(response.headers.get("content-type") ?? "", /text\/html/);
    const html = await response.text();
    const tags = metaTags(html);
    const nodes = [...elements(parseFragment(html))];
    const schema = structuredData(html);
    if (!tags.get("robots")?.includes("noindex")) {
      const canonicalTag = html.match(/<link\b(?=[^>]*\brel="canonical")[^>]*>/i)?.[0];
      const canonical = canonicalTag?.match(/\bhref="([^"]+)"/)?.[1];
      assert(canonical, `${path}: canonical URL`);
      assert.equal(new URL(canonical).origin, "https://openship.io", `${path}: canonical origin`);
      assert(tags.get("description")?.trim(), `${path}: meta description`);
      indexable.add(new URL(canonical).pathname);
      assert.equal(
        nodes.filter((node) => node.tagName === "h1").length,
        1,
        `${path}: main heading`,
      );
      navigation.set(path, pageNavigation(nodes, path));
      if (path === "/docs" || path.startsWith("/docs/")) {
        docs.add(path);
        assert.equal(new URL(canonical).pathname, path, `${path}: docs canonical`);
        const slug = path.slice("/docs".length);
        const imagePath = `/docs-og${slug}`;
        for (const route of [path, imagePath, `/docs-raw${slug}`]) {
          assert(Object.hasOwn(prerender.routes, route), `${route}: missing build output`);
        }
        for (const key of ["og:image", "twitter:image"])
          assert.equal(new URL(tags.get(key)).pathname, imagePath, `${path}: wrong ${key}`);
        const markdown = await request(origin, `${path}.md`);
        assert.match(markdown.headers.get("content-type") ?? "", /text\/markdown/);
        const body = await markdown.text();
        assert.doesNotMatch(body, /\u0000|src="__img\d+"|<MemoryBudget|<DocsScreenshot/, path);
        const heading = /^# (.+)$/m.exec(body)?.[1];
        const document = schema.find((item) => ["TechArticle", "WebPage"].includes(item["@type"]));
        assert.equal(document?.url, canonical, path);
        assert.equal(document.headline, heading, path);
        assert(heading, `${path}: Markdown heading`);
        for (const key of ["og:title", "twitter:title"])
          assert.equal(tags.get(key), `${heading} – OpenShip Docs`, `${path}: incorrect ${key}`);
      }
    }
    const first = path.split("/")[1];
    const locale = locales.includes(first) ? first : "en";
    const localPath = locales.includes(first) ? path.slice(first.length + 1) || "/" : path;
    const trail = schema.find((item) => item["@type"] === "BreadcrumbList")?.itemListElement;
    if (trail) {
      for (const [index, { item, position }] of trail.entries()) {
        const url = new URL(item);
        assert.equal(url.origin, "https://openship.io", path);
        assert(paths.has(url.pathname), `${path}: missing breadcrumb target ${item}`);
        const lang = url.pathname.split("/")[1];
        assert.equal(locales.includes(lang) ? lang : "en", locale, path);
        assert.equal(position, index + 1, path);
      }
      assert.equal(new URL(trail.at(-1).item).pathname, path, path);
    }
    if (localPath.startsWith("/apps/") || localPath === "/download") {
      const app = schema.find((item) => item["@type"] === "SoftwareApplication");
      assert.equal(app?.url, `https://openship.io${path}`, path);
      assert.equal(app.inLanguage, locale, path);
    }
    if (localPath === "/support") {
      const page = schema.find((item) => item["@type"] === "ContactPage");
      assert.equal(page?.inLanguage, locale, path);
      assert.equal(page.mainEntity.email, "support@openship.io", path);
      assert.equal(new URL(page.mainEntity.url).pathname, "/support", path);
      const links = nodes.filter((node) => node.tagName === "a").map((node) => attr(node, "href"));
      assert(links.includes("mailto:" + page.mainEntity.email), path);
      assert(links.includes(page.mainEntity.url), path);
    }
    if (localPath.startsWith("/blog?")) {
      assert.match(tags.get("robots") ?? "", /noindex/, path);
      assert(
        nodes.some(
          (node) =>
            node.tagName === "link" &&
            attr(node, "rel") === "canonical" &&
            attr(node, "href") === "https://openship.io/blog",
        ),
        path,
      );
      assert(
        nodes.some((node) => node.tagName === "a" && attr(node, "href")?.startsWith("/blog/")),
        path,
      );
    }
    if (localPath === "/blog" || localPath.startsWith("/blog/")) {
      await verifyBlog(origin, path, locale, nodes, tags, schema);
    }
    if (localPath === "/") verifyLanguageLinks(nodes, localPath);
    if (["/", "/agents", "/email", "/pricing"].includes(localPath)) {
      verifyLandingPanels(nodes, path, localPath);
    }
    if (
      localPath === "/" ||
      localPath === "/agents" ||
      /^\/cloud-providers(?:\/|$)/.test(localPath)
    ) {
      await verifyProductOverview(origin, path, locale, localPath, schema, nodes);
    }
    assert.match(html, new RegExp(`<html[^>]*lang="${locale}"`), `${path}: document language`);
    if (locale === "ar") assert.match(html, /<html[^>]*dir="rtl"/, `${path}: Arabic direction`);
    // The sign-in page sends visitors to the dashboard and has its own canonical there.
    if (
      locales.includes(first) &&
      path.split("/")[2] !== "login" &&
      translatedSections.has(path.split("/")[2] ?? "")
    ) {
      assert(html.includes(`href="https://openship.io${path}"`), `${path}: canonical locale URL`);
      for (const language of [...locales, "x-default"])
        assert(
          html.includes(`hrefLang="${language}"`) || html.includes(`hreflang="${language}"`),
          `${path}: alternate ${language}`,
        );
    }
    assert.equal(tags.get("twitter:card"), "summary_large_image", `${path}: Twitter card`);
    for (const key of ["og:image", "twitter:image"]) {
      assert(tags.get(key), `${path}: missing ${key}`);
      const image = new URL(tags.get(key));
      assert.equal(
        image.origin,
        "https://openship.io",
        `${path}: preview must use the public site URL`,
      );
      images.add(`${image.pathname}${image.search}`);
    }
    pages.set(path, tags);
  });

  const sitemapIndex = await (await request(origin, "/sitemap.xml")).text();
  const sitemapUrls = [...sitemapIndex.matchAll(/<loc>([^<]+)<\/loc>/g)].map(([, url]) => url);
  assert(sitemapUrls.length > 0, "Sitemap index contains public sitemaps");
  const listed = new Set();
  for (const url of sitemapUrls) {
    const xml = await (await request(origin, new URL(url).pathname)).text();
    for (const [, location] of xml.matchAll(/<loc>([^<]+)<\/loc>/g)) {
      const parsed = new URL(location);
      assert.equal(parsed.origin, "https://openship.io", "Sitemap uses public canonical URLs");
      assert(!listed.has(parsed.pathname), `Duplicate sitemap URL: ${parsed.pathname}`);
      listed.add(parsed.pathname);
    }
  }
  for (const path of indexable) assert(listed.has(path), `${path}: missing from the sitemap`);
  for (const path of listed)
    assert(indexable.has(path), `${path}: sitemap URL has no verified canonical page`);
  console.log(
    `Docs coverage verified: ${docs.size} prerendered pages with Markdown, heading links and matching previews.`,
  );
  verifyNavigation(navigation, listed);
  console.log(
    `Sitemap coverage verified: ${indexable.size} indexable public pages reachable from home.`,
  );
  for (const [page, tags] of pages) {
    const segments = new URL(page, origin).pathname.split("/").filter(Boolean);
    if (locales.includes(segments[0])) segments.shift();
    const [section] = segments;
    const pathname = "/" + segments.join("/");
    const hasShareCard =
      [
        "about",
        "agents",
        "apps",
        "blog",
        "changelog",
        "cloud-providers",
        "contact",
        "features",
        "email",
        "login",
        "privacy",
        "sla",
        "support",
        "terms",
        "trust",
      ].includes(section) || pathname === "/compare";
    if (pathname !== "/deploy" && !hasShareCard) continue;
    const expected = pathname === "/deploy" ? "/og/deploy.png" : `/share${pathname}`;
    for (const key of ["og:image", "twitter:image"])
      assert.equal(
        new URL(tags.get(key)).pathname,
        expected,
        `${page}: ${key} must match the page`,
      );
  }
  assert.match(pages.get("/pricing").get("og:title"), /Pricing/);
  // These pages own their images. Inheriting the homepage's metadata can hide
  // a route's provider artwork even when its image handler itself works.
  const customPreviews = [...paths].filter(
    (path) =>
      path === "/pricing" ||
      path === "/migrate" ||
      path.startsWith("/migrate/") ||
      path.startsWith("/compare/"),
  );
  for (const path of customPreviews) {
    for (const [key, filename] of [
      ["og:image", "opengraph-image"],
      ["twitter:image", "twitter-image"],
    ]) {
      assert(
        publicPath(new URL(pages.get(path).get(key)).pathname)?.startsWith(`${path}/${filename}`),
        `${path}: ${key} must use its own image`,
      );
    }
  }
  assert.match(
    publicPath(new URL(pages.get("/download").get("og:image")).pathname),
    /^\/download\/opengraph-image/,
  );
  assert.match(
    publicPath(new URL(pages.get("/download").get("twitter:image")).pathname),
    /^\/download\/twitter-image/,
  );

  assert.match(pages.get("/referrals").get("og:title"), /OpenShip Referral/);
  for (const key of ["og:image", "twitter:image"]) {
    assert.match(
      publicPath(new URL(pages.get("/referrals").get(key)).pathname),
      /^\/referrals\/(opengraph|twitter)-image/,
    );
  }

  await each(images, async (path) => {
    const response = await request(origin, path, true);
    assert.match(response.headers.get("content-type") ?? "", /image\/png/);
    const png = Buffer.from(await response.arrayBuffer());
    assert(png.subarray(0, 8).equals(Buffer.from("89504e470d0a1a0a", "hex")), "Not a PNG");
    assert.equal(png.readUInt32BE(16), 1200, "Preview width");
    assert.equal(png.readUInt32BE(20), 630, "Preview height");
    assert(png.length < 5 * 1024 * 1024, "Preview exceeds Twitter's 5 MB limit");
  });
  console.log(`Social previews verified: ${paths.size} pages, ${images.size} images (1200 × 630).`);
} finally {
  if (server.exitCode === null && server.signalCode === null) {
    const exited = once(server, "exit");
    const timeout = setTimeout(() => server.kill("SIGKILL"), 10_000);
    server.kill("SIGTERM");
    await exited;
    clearTimeout(timeout);
  }
}
