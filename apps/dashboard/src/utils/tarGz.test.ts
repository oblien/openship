import { gunzipSync } from "node:zlib";
import { describe, expect, it } from "vitest";

import { buildFolderTarGz, collectFolderFiles, htmlSite, readDroppedSource } from "./tarGz";

const LONG_PATHS = [
  // >100 bytes, non-ASCII: multi-byte UTF-8 makes bytes != UTF-16 length.
  "docs/content/zh/指南/快速开始/安装与配置/部署到自托管服务器/使用容器镜像进行部署/常见问题与故障排除.md",
  "public/imágenes/categorías/decoración/habitación-pequeña/fotografía-de-demostración-número-uno-versión-final.jpg",
  // >100 bytes, ASCII only.
  `src/${"a".repeat(40)}/${"b".repeat(40)}/${"c".repeat(40)}/index.ts`,
];

function folderFile(path: string, body: string): File {
  const file = new File([body], path.split("/").pop()!);
  Object.defineProperty(file, "webkitRelativePath", { value: `myapp/${path}` });
  return file;
}

async function buildTar(paths: string[]): Promise<Buffer> {
  const { entries } = collectFolderFiles(paths.map((p) => folderFile(p, `content of ${p}`)));
  const blob = await buildFolderTarGz(entries);
  return gunzipSync(Buffer.from(await blob.arrayBuffer()));
}

/** Split a PAX extended-header body into its raw records (as bytes). */
function paxRecords(body: Buffer): { declared: number; actual: number }[] {
  const out: { declared: number; actual: number }[] = [];
  let pos = 0;
  while (pos < body.length && body[pos] !== 0) {
    const space = body.indexOf(0x20, pos);
    const declared = Number(body.subarray(pos, space).toString("ascii"));
    const newline = body.indexOf(0x0a, space);
    out.push({ declared, actual: newline + 1 - pos });
    pos = newline + 1;
  }
  return out;
}

describe("buildFolderTarGz long paths", () => {
  // The server extracts uploads with node-tar, which skips a PAX record whose
  // declared length is wrong and falls back to the truncated 100-byte ustar
  // name: the file lands at a cut-off path without any error.
  it.each(LONG_PATHS)("writes a PAX path record whose length is its UTF-8 byte count: %s", async (path) => {
    expect(Buffer.byteLength(path)).toBeGreaterThan(100);
    const archive = await buildTar([path]);
    expect(String.fromCharCode(archive[156]!)).toBe("x");
    const size = parseInt(archive.subarray(124, 136).toString("ascii"), 8);
    const body = archive.subarray(512, 512 + size);
    const records = paxRecords(body);
    expect(records).toHaveLength(1);
    expect(records[0]!.declared).toBe(records[0]!.actual);
    expect(records[0]!.actual).toBe(size);
    expect(body.toString("utf8")).toBe(`${size} path=${path}\n`);
  });
});

describe("browser uploads", () => {
  it("publishes a single HTML file as index.html and preserves its exact bytes", async () => {
    const original = "<title>Example</title><script>throw new Error()</script>";
    const file = new File([original], "Landing.HTM");
    const site = htmlSite(file);
    expect(site.name).toBe("Landing");
    const tar = gunzipSync(Buffer.from(await (await buildFolderTarGz(site.entries)).arrayBuffer()));
    expect(tar.subarray(0, 100).toString().split("\0")[0]).toBe("index.html");
    expect(tar.subarray(512, 512 + original.length).toString()).toBe(original);
    expect(file.name).toBe("Landing.HTM");
    expect(() => htmlSite(new File(["not html"], "tool.js"))).toThrow();
    expect(() => htmlSite(new File([], "empty.html"))).toThrow();
  });

  it("keeps nested assets and filters credentials and generated files before packing", () => {
    const selection = collectFolderFiles([
      "index.html", "css/main.css", ".env", "src/.env.production", ".git/HEAD",
      ".npmrc", ".ssh/id_rsa", "node_modules/package/index.js", "dist/output.js",
    ].map(path => folderFile(path, "test")));
    expect(selection.name).toBe("myapp");
    expect(selection.entries.map(item => item.path)).toEqual(["index.html", "css/main.css"]);
  });

  it("drains every batch of a dropped directory and skips ignored directories before reading", async () => {
    const file = (name: string) => ({
      name, isDirectory: false, file: (accept: (file: File) => void) => accept(new File([name], name)),
    });
    const directory = (name: string, ...batches: unknown[][]) => ({
      name, isDirectory: true,
      createReader: () => ({ readEntries: (accept: (items: unknown[]) => void) => accept(batches.shift() ?? []) }),
    });
    const root = directory("site", [file("index.html")], [
      directory("images", [file("icon.svg")]), { name: "node_modules", isDirectory: true },
    ]);
    const drop = { items: [{ kind: "file", webkitGetAsEntry: () => root }] } as unknown as DataTransfer;
    const site = await readDroppedSource(drop);
    expect(site).toMatchObject({ name: "site", entries: [{ path: "index.html" }, { path: "images/icon.svg" }] });
    await expect(readDroppedSource({ files: [], items: [] } as unknown as DataTransfer)).rejects.toThrow();
  });
});
