import { reportCaughtError } from "@repo/core/diagnostics";
import { createHash } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import { copyFile, mkdtemp, rm, mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { pipeline } from "node:stream/promises";
import { crc32 } from "node:zlib";
import { create } from "tar";
import { open, type Entry, type ZipFile } from "yauzl";
import { ValidationError } from "@repo/contracts";
import { MAX_SOURCE_ENTRIES } from "./source-files";
import { sourceByteLimit } from "./source-archive";

export interface PublishedApp {
  digest: string;
  entry: string;
  runtime: string;
  payloadDigest: string;
}

export async function sha256(path: string) {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  return hash.digest("hex");
}

// Read one member at a time. Never follow links or trust the advertised
// uncompressed length without also limiting and checksumming the stream.
async function unpack(archive: string, root: string) {
  const zip = await new Promise<ZipFile>((resolve, reject) =>
    open(archive, { lazyEntries: true, strictFileNames: true, autoClose: false },
      (error, file) => error ? reject(error) : resolve(file!)));
  const seen = new Set<string>();
  const files = new Set<string>();
  let remaining = 1024 ** 3;
  async function extract(entry: Entry) {
    const directory = entry.fileName.endsWith("/");
    const name = directory ? entry.fileName.slice(0, -1) : entry.fileName;
    const kind = (entry.externalFileAttributes >>> 16) & 0xf000;
    if (name.length > 4096 || /[\\:\x00-\x1f\x7f]/.test(name) ||
        name.split("/").some(part => !part || part === "." || part === "..") ||
        seen.has(name) || entry.isEncrypted() || ![0, 8].includes(entry.compressionMethod) ||
        (kind && kind !== (directory ? 0x4000 : 0x8000)) || (directory && entry.uncompressedSize))
      throw new ValidationError("Unsupported or duplicate ZIP entry");
    seen.add(name);
    remaining -= entry.uncompressedSize;
    if (remaining < 0) throw new ValidationError("Expanded publish ZIP exceeds 1 GiB");
    const path = join(root, name);
    await mkdir(directory ? path : dirname(path), { recursive: true });
    if (directory) return;
    const stream = await new Promise<NodeJS.ReadableStream>((resolve, reject) =>
      zip.openReadStream(entry, (error, value) => error ? reject(error) : resolve(value!)));
    let checksum = 0;
    const limit = sourceByteLimit(entry.uncompressedSize);
    limit.on("data", chunk => { checksum = crc32(chunk, checksum); });
    await pipeline(stream, limit, createWriteStream(path, { flags: "wx", mode: 0o644 }));
    if (checksum !== entry.crc32) throw new ValidationError("Corrupt publish ZIP member");
    files.add(name);
  }
  try {
    if (zip.entryCount > MAX_SOURCE_ENTRIES) throw new ValidationError("Too many ZIP entries");
    await new Promise<void>((resolve, reject) => {
      zip.once("error", reject);
      zip.once("end", resolve);
      zip.on("entry", (entry: Entry) => {
        extract(entry).then(() => zip.readEntry()).catch(reject);
      });
      zip.readEntry();
    });
    return files;
  } finally {
    zip.close();
  }
}

async function detect(root: string, files: Set<string>, selection: string) {
  const candidates = [...files].filter(path => {
    if (!/^(?:[^/]+\/)?[A-Za-z0-9_][A-Za-z0-9_.-]*\.dll$/.test(path)) return false;
    const stem = path.slice(0, -4);
    return files.has(stem + ".runtimeconfig.json") && files.has(stem + ".deps.json");
  });
  const entry = selection || (candidates.length === 1 ? candidates[0] : "");
  if (!candidates.length) throw new ValidationError("Expected a published DLL with matching runtimeconfig.json and deps.json");
  if (!entry || !candidates.includes(entry))
    throw new ValidationError("Select a published DLL: " + candidates.slice(0, 20).join(", "));
  const directory = dirname(entry);
  if (directory !== "." && [...files].some(file => !file.startsWith(directory + "/")))
    throw new ValidationError("Put the complete published app at the ZIP root or in one wrapper directory.");
  if (!(await stat(join(root, entry))).size)
    throw new ValidationError("The selected DLL is empty.");
  const stem = join(root, entry.slice(0, -4));
  const config = stem + ".runtimeconfig.json";
  if ((await stat(config)).size > 1024 ** 2 || (await stat(stem + ".deps.json")).size > 32 * 1024 ** 2)
    throw new ValidationError("Publish metadata too large");
  const options = JSON.parse(await readFile(config, "utf8")).runtimeOptions;
  const deps = JSON.parse(await readFile(stem + ".deps.json", "utf8"));
  const frameworks = options?.frameworks ?? [options?.framework];
  const runtime = /^net(6|8|9|10)\.0$/.exec(options?.tfm)?.[1];
  if (!runtime || options.includedFrameworks || !Array.isArray(frameworks) ||
      !frameworks.some(f => f?.name === "Microsoft.AspNetCore.App") ||
      frameworks.some(f => !["Microsoft.NETCore.App", "Microsoft.AspNetCore.App"].includes(f?.name) ||
        !/^\d+\.0\.\d+$/.test(f.version) || !f.version.startsWith(runtime + ".")) ||
      !new RegExp("^\\.NETCoreApp,Version=v" + runtime + "\\.0(?:/linux-(?:x64|arm64))?$").test(deps.runtimeTarget?.name) ||
      files.has(dirname(entry) === "." ? "libcoreclr.so" : dirname(entry) + "/libcoreclr.so"))
    throw new ValidationError("Expected a framework-dependent ASP.NET Core Linux publish for .NET 6, 8, 9 or 10");
  return { entry, runtime: runtime + ".0" };
}

export function runtimeDockerfile(app: Pick<PublishedApp, "entry" | "runtime">) {
  return [
    "FROM mcr.microsoft.com/dotnet/aspnet:" + app.runtime,
    "WORKDIR /app",
    "ADD publish.tar.gz ./",
    "EXPOSE 8080",
    'ENTRYPOINT ["sh","-c","exec dotnet ' + basename(app.entry) + ' --urls http://0.0.0.0:${PORT:-8080}"]',
    "",
  ].join("\n");
}

// Keep application files opaque to source detection and transfer filters.
export async function preparePublish(archive: string, root: string, context: string, selection: string): Promise<PublishedApp> {
  try {
    const files = await unpack(archive, root);
    const app = await detect(root, files, selection);
    const payload = join(context, "publish.tar.gz");
    await create({ cwd: dirname(join(root, app.entry)), file: payload, gzip: true, portable: true, noMtime: true }, ["."]);
    await writeFile(join(context, "Dockerfile"), runtimeDockerfile(app));
    return { ...app, digest: await sha256(archive), payloadDigest: await sha256(payload) };
  } catch (error) {
    if (error instanceof ValidationError) throw error;
    throw new ValidationError("Invalid or incomplete .NET publish ZIP");
  }
}

// Sessions expire after an hour. Promote only admitted artifacts to a private
// project cache, with the original ZIP outside the Docker build context.
export async function retainPublish(root: string, projectId: string, staging: string, app: PublishedApp) {
  const project = createHash("sha256").update(projectId).digest("hex");
  const parent = join(root, "published-apps", project);
  await mkdir(parent, { recursive: true, mode: 0o700 });
  const directory = await mkdtemp(join(parent, app.digest + "-"));
  try {
    await copyFile(join(staging, "publish.zip"), join(directory, "publish.zip"));
    const context = join(directory, "context");
    await mkdir(context);
    for (const name of ["Dockerfile", "publish.tar.gz"])
      await copyFile(join(staging, name), join(context, name));
    await verifyPublish(context, app);
    return context;
  } catch (error) {
    await rm(directory, { recursive: true, force: true });
    throw error;
  }
}

export async function verifyPublish(context: string, app: PublishedApp) {
  const valid = await Promise.all([
    sha256(join(dirname(context), "publish.zip")),
    sha256(join(context, "publish.tar.gz")),
    readFile(join(context, "Dockerfile"), "utf8"),
  ]).then(([digest, payload, recipe]) =>
    digest === app.digest && payload === app.payloadDigest && recipe === runtimeDockerfile(app),
    () => { throw new ValidationError("Retained .NET publish artifact is unavailable. Upload the ZIP again."); });
  if (!valid) throw new ValidationError("Retained .NET publish artifact is missing or changed. Upload the ZIP again.");
}

/** An insert can commit before a later build-session write fails. Only
 * reclaim our fresh directory when the deployment is known to be absent. */
export async function admitPublish<T>(input: {
  root: string;
  projectId: string;
  staging: string;
  app: PublishedApp;
  queue(context: string): Promise<T>;
  referenced(): Promise<boolean>;
}): Promise<T> {
  const context = await retainPublish(input.root, input.projectId, input.staging, input.app);
  try {
    return await input.queue(context);
  } catch (error) {
    try {
      if (!(await input.referenced())) await rm(dirname(context), { recursive: true, force: true });
    } catch (cleanupError) {
      reportCaughtError(cleanupError, "platform/dotnet-publish");
    }
    throw error;
  }
}
