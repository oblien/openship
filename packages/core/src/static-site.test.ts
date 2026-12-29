import { describe, expect, it } from "vitest";
import { staticSiteIssue } from "./static-site";

const index = { path: "index.html", size: 1 };
const manifest = "_next/static/abc/_buildManifest.js";
const entries = (...paths: string[]) => paths.map(path => ({ path, size: 1 }));

describe("static site publication", () => {
  it("requires a nonempty index at the root", () => {
    expect(staticSiteIssue([{ ...index, size: 0 }])).toEqual({ kind: "missingIndex" });
    expect(staticSiteIssue([{ path: "dist/index.html", size: 512 }])).toEqual({ kind: "missingIndex" });
  });

  it("allows browser assets and limits the uncompressed total", () => {
    const assets = ["assets/app.mjs", "main.css", "favicon.ico", "manifest.json", "robots.txt", "sitemap.xml"];
    const files = [index, ...assets.map(path => ({ path, size: 1 }))];
    expect(staticSiteIssue([...files, { path: "large.webp", size: 25_000_000 - files.length }])).toBeNull();
    expect(staticSiteIssue([...files, { path: "large.webp", size: 25_000_000 }])).toEqual({ kind: "tooLarge" });
  });

  it("counts the index toward the 1,000 file limit", () => {
    const files = Array.from({ length: 999 }, (_, i) => ({ path: `icons/${i}.svg`, size: 128 }));
    expect(staticSiteIssue([index, ...files])).toBeNull();
    expect(staticSiteIssue([index, ...files, { path: "app.js", size: 1 }])).toEqual({ kind: "tooMany" });
  });

  it.each(["guides/about", "guides/about/index"])("keeps Next App Router payloads for %s in any order", route => {
    const files = entries(
      "__next._tree.txt", "__next._full.txt", "__next.__PAGE__.txt", "index.txt",
      "guides/about/__next.guides.about.__PAGE__.txt", "guides/about/__next._tree.txt",
      route + ".txt", route + ".html", "index.html", manifest,
    );
    expect(staticSiteIssue(files)).toBeNull();
    expect(staticSiteIssue(files.reverse())).toBeNull();
  });

  it("keeps Pages Router data for the exported build and matching pages", () => {
    expect(staticSiteIssue(entries(
      "_next/data/abc/index.json", "_next/data/abc/blog/post.json", "_next/data/abc/about.json",
      manifest, "index.html", "blog/post.html", "about/index.html",
    ))).toBeNull();
  });

  it.each(["notes.txt", "about.txt", "notes.json", "guides/__next._tree.txt", "_next/data/other/index.json",
    "_next/data/abc/private.json", "data/customers.json", "vendor/credentials.js", "src/app.js.map"])(
    "refuses unrelated files in a Next export and identifies %s", path => {
      expect(staticSiteIssue(entries("index.html", "index.txt", manifest, path))).toEqual({ kind: "unsupported", path });
    },
  );

  it("rejects duplicate paths", () => {
    expect(staticSiteIssue([index, index])).toEqual({ kind: "unsupported", path: "index.html" });
    expect(staticSiteIssue(entries("index.html", "INDEX.HTML"))).toEqual({ kind: "unsupported", path: "INDEX.HTML" });
    expect(staticSiteIssue(entries("index.html", "café.js", "cafe\u0301.js"))).toEqual({ kind: "unsupported", path: "cafe\u0301.js" });
  });

  it.each([".env", "assets/.git/config.js", "src/../index.js", "/absolute.js", "package.json",
    "server.js", "app.js.map", "credentials.js", "app.config.js", "node_modules/module.js",
    "app.php", "private.pem", "backup.tar.gz", "service/secret.mjs",
    "assets/robots.txt", "src/manifest.json", "index.html.bak", "src/APP.CONFIG.JS", "FILES/Server.MJS",
    "file.constructor", "html", "assets/NODE_MODULES/library.js", "folder/%2e%2e/file.js", "~user/app.js",
    "index.html/file.js", "INDEX.HTML/file.js", "a/".repeat(32) + "a.js", "é".repeat(119) + ".js",
    "é".repeat(120) + "/" + "b".repeat(237) + ".js", "__MACOSX/main.js",
    "index.txt", "__next._tree.txt", "_next/data/abc/index.json"])("rejects %s", path => {
    expect(staticSiteIssue([index, { path, size: 1 }])).toEqual({ kind: "unsupported", path });
  });
});
