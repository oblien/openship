/**
 * Regenerate the edge image config and first-boot scripts.
 *
 * The conf is COPYed into the edge image and so can't read a TS constant at
 * runtime; this is how the shared values (dict sizes, the ACME loopback port, the
 * challenge docroot, the sites-enabled path) get into it without a hand-kept copy.
 * `src/infra/edge-baked-conf.test.ts` fails if the checked-in file drifts from this
 * output, so run it after touching any of those constants.
 *
 *   bun run edge:conf        # from packages/adapters
 */

import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { bakedEdgeNginxConf } from "../src/infra/edge-baked-conf";
import { DEFAULT_EDGE_REAL_IP_HEADER, edgeRealIpConf } from "../src/infra/edge-real-ip";
import { edgeIpv6SetupScript } from "../src/infra/edge-ipv6";

const dir = join(dirname(fileURLToPath(import.meta.url)), "../../../apps/edge");
for (const [name, content] of [
  ["nginx.conf", bakedEdgeNginxConf()],
  ["setup-ipv6.sh", edgeIpv6SetupScript()],
  ["real-ip-default.inc", edgeRealIpConf(DEFAULT_EDGE_REAL_IP_HEADER, [])],
] as const) {
  const target = join(dir, name);
  if (existsSync(target) && readFileSync(target, "utf8") === content) continue;
  writeFileSync(target, content);
  console.log(`updated ${target}`);
}
