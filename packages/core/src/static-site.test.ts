import { describe, expect, it } from "vitest";
import { staticSiteIssue } from "./static-site";

const index = { path: "index.html", size: 1 };

describe("static site publication", () => {
  it("requires a nonempty index at the root", () => {
    expect(staticSiteIssue([{ ...index, size: 0 }])).toBe("missingIndex");
    expect(staticSiteIssue([{ path: "dist/index.html", size: 512 }])).toBe("missingIndex");
  });

  it("allows browser assets and limits the uncompressed total", () => {
    const assets = ["assets/app.mjs", "main.css", "favicon.ico", "manifest.json", "robots.txt", "sitemap.xml"];
    const files = [index, ...assets.map(path => ({ path, size: 1 }))];
    expect(staticSiteIssue([...files, { path: "large.webp", size: 25_000_000 - files.length }])).toBeNull();
    expect(staticSiteIssue([...files, { path: "large.webp", size: 25_000_000 }])).toBe("tooLarge");
  });

  it("counts the index toward the 1,000 file limit", () => {
    const files = Array.from({ length: 999 }, (_, i) => ({ path: `icons/${i}.svg`, size: 128 }));
    expect(staticSiteIssue([index, ...files])).toBeNull();
    expect(staticSiteIssue([index, ...files, { path: "app.js", size: 1 }])).toBe("tooMany");
  });

  it.each([".env", "assets/.git/config.js", "src/../index.js", "/absolute.js", "package.json",
    "server.js", "app.js.map", "credentials.js", "app.config.js", "node_modules/module.js",
    "app.php", "private.pem", "backup.tar.gz", "service/secret.mjs",
    "assets/robots.txt", "src/manifest.json", "index.html.bak", "src/APP.CONFIG.JS", "FILES/Server.MJS",
    "file.constructor", "html", "assets/NODE_MODULES/library.js", "folder/%2e%2e/file.js"])("rejects %s", path => {
    expect(staticSiteIssue([index, { path, size: 1 }])).toBe("unsupported");
  });
});
