import { gunzipSync } from "node:zlib";
import { describe, expect, it } from "vitest";

import { buildFolderTarGz, collectDroppedFolder, collectFolderFiles, collectHtmlFile } from "./tarGz";

it("stages one HTML file at the site root and only offers public hosting when requested", () => {
  const file = new File(["<h1>Hello</h1>"], "Home.HTM");
  const source = [{ path: "index.html", file }];
  expect(collectHtmlFile(file)).toEqual({ source });
  expect(collectHtmlFile(file, true)).toEqual({ source, site: source });
  expect(collectHtmlFile(new File(["secret"], ".env"), true)).toEqual({ source: [] });
  expect(collectHtmlFile(new File([], "empty.html"), true)).toEqual({ source: [] });
});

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
  const { source } = collectFolderFiles(paths.map((p) => folderFile(p, `content of ${p}`)));
  const blob = await buildFolderTarGz(source);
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

function file(name: string) {
  return { name, isFile: true, file: (read: (file: File) => void) => read(new File([name], name)) };
}

function directory(name: string, ...batches: unknown[][]) {
  return {
    name,
    isDirectory: true,
    createReader: () => ({
      readEntries: (read: (entries: unknown[]) => void) => read(batches.shift() ?? []),
    }),
  } as unknown as FileSystemDirectoryEntry;
}

describe("folder collection", () => {
  it("preserves the same paths for the picker and multi-batch directory drops", async () => {
    const dropped = await collectDroppedFolder(directory("myapp",
      [file("package.json"), directory("dist", [file("bundle.js")])],
      [directory("src", [directory("node_modules", [file("pkg.js")]), directory("data", [file("info.json")])])],
    ));
    const picked = collectFolderFiles([
      "package.json", "dist/bundle.js", "src/node_modules/pkg.js", "src/data/info.json",
    ].map((path) => folderFile(path, "")));
    const expected = ["package.json", "src/data/info.json"];
    expect(dropped.source.map(({ path }) => path)).toEqual(expected);
    expect(picked.source.map(({ path }) => path)).toEqual(expected);
    const archive = gunzipSync(Buffer.from(await (await buildFolderTarGz(dropped.source)).arrayBuffer()));
    expect(archive.toString()).toContain("src/data/info.json");
  });

  it("packs all public assets from either picker without changing the source archive", async () => {
    const paths = ["index.html", "data/chart.js", "assets/vendor/theme.css", "build/base.css", "dist/main.js"];
    const picked = collectFolderFiles(paths.map(path => folderFile(path, path)), true);
    const dropped = await collectDroppedFolder(directory("site",
      [file("index.html"), directory("data", [file("chart.js")])],
      [directory("assets", [directory("vendor", [file("theme.css")])])],
      [directory("build", [file("base.css")]), directory("dist", [file("main.js")])],
    ), true);
    for (const selection of [picked, dropped]) {
      expect(selection.source.map(f => f.path)).toEqual(["index.html"]);
      expect(selection.site?.map(f => f.path)).toEqual(paths);
      const archive = await buildFolderTarGz(selection.site!);
      const tar = gunzipSync(Buffer.from(await archive.arrayBuffer())).toString();
      for (const path of paths) expect(tar).toContain(path);
    }
  });

  it("prunes hidden and dependency directories without offering a partial publication", async () => {
    for (const name of ["node_modules", ".git", ".next"]) {
      const forbidden = { name, isDirectory: true, createReader() { throw new Error("must not descend"); } };
      const dropped = await collectDroppedFolder(directory("site", [forbidden, file("index.html")]), true);
      expect(dropped.issue).toEqual({ kind: "unsupported", path: name });
      expect(dropped.site).toBeUndefined();
      expect(dropped.source.map(f => f.path)).toEqual(["index.html"]);
      const picked = collectFolderFiles([folderFile("index.html", "home"), folderFile(name + "/a.js", "")], true);
      expect(picked.issue).toEqual({ kind: "unsupported", path: name + "/a.js" });
      expect(picked.site).toBeUndefined();
    }
  });

  it("counts assets in source-excluded directories against the site limits", () => {
    const items = Array.from({ length: 1000 }, (_, i) => folderFile(`data/${i}.js`, "x"));
    const picked = collectFolderFiles([...items, folderFile("index.html", "ok")], true);
    expect(picked.issue).toEqual({ kind: "tooMany" });
    expect(picked.site).toBeUndefined();
    expect(picked.source).toHaveLength(1);
  });
});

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
