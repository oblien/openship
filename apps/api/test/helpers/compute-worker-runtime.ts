import { execFile } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";

/** Run the bytes captured at the simulated Workers API boundary in the official local runtime. */
export async function verifyComputeWorker(
  binary: string,
  module: string,
  asset: Buffer,
  date: string,
) {
  const dir = await mkdtemp(join(tmpdir(), "openship-workers-"));
  try {
    await mkdir(join(dir, "public"));
    await Promise.all([
      writeFile(join(dir, "published.mjs"), module),
      writeFile(join(dir, "public/index.html"), asset),
      writeFile(
        join(dir, "wrangler.json"),
        JSON.stringify({
          name: "openship-destination-test",
          main: "test.mjs",
          compatibility_date: date,
          assets: { directory: "./public", binding: "ASSETS" },
        }),
      ),
      writeFile(
        join(dir, "test.mjs"),
        `import app from "./published.mjs";
export default {async test(_controller, env) {
  const response = await app.fetch(new Request("https://fixture.test/"),env);
  if(response.status !== 200 || await response.text() !== "Hello from OpenShip")
    throw new Error("The published Worker could not serve its uploaded asset");
}};`,
      ),
    ]);
    await promisify(execFile)(
      binary,
      ["test", "--experimental", "--socket-addr", "http=127.0.0.1:0", "wrangler.json"],
      {
        cwd: dir,
        timeout: 30_000,
      },
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
