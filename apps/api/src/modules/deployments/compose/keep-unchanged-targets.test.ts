import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

/**
 * #2115: a code-only push recreated unchanged image-only Compose services
 * (postgres down ~30s per push). Routing matches an empty `rootDirectory`
 * against every changed path, so the image-only service became an explicit
 * target — and explicit targets skip `isExternalUnchanged`, the carry check
 * that keeps it running on a full deploy.
 *
 * The fix is provenance, not routing: targets picked by changed-path routing
 * (push webhook, manual smart redeploy) are "probably affected", so the
 * deploy still runs the unchanged check for them. An explicit service
 * selection or a refresh keeps recreating, as before. Driving the full
 * webhook → queue → pipeline → deploy chain needs a runtime, a docker host
 * and a repo layer, so this pins the WIRING as a source contract — the same
 * approach `strict-service-scope.test.ts` takes for the neighbouring flag.
 */
const src = (rel: string) => readFileSync(new URL(rel, import.meta.url), "utf8");

const webhookPush = src("../../git/webhook-push.ts");
const buildService = src(
  "../../../../../../packages/platform/src/engine/modules/deployments/build.service.ts",
);
const buildConfig = src(
  "../../../../../../packages/platform/src/engine/modules/deployments/build-config.ts",
);
const pipeline = src(
  "../../../../../../packages/platform/src/engine/modules/deployments/compose/pipeline.ts",
);
const deployService = src(
  "../../../../../../packages/platform/src/engine/modules/deployments/compose/deploy.service.ts",
);

describe("path-routed targets keep unchanged image-only services running (#2115)", () => {
  it("the webhook marks only routed serviceIds, never a force-all deploy", () => {
    expect(webhookPush).toContain("keepUnchangedTargets = true;");
    expect(webhookPush).toContain(
      "keepUnchangedTargets: keepUnchangedTargets || undefined,",
    );
    // The mark is set inside the routed-services branch, after routing ran.
    const routedAt = webhookPush.indexOf('routed.mode === "services"');
    const markedAt = webhookPush.indexOf("keepUnchangedTargets = true;");
    expect(routedAt).toBeGreaterThan(-1);
    expect(markedAt).toBeGreaterThan(routedAt);
  });

  it("is persisted onto the snapshot, and only alongside a target subset", () => {
    expect(buildService).toContain(
      "if (opts.keepUnchangedTargets && opts.serviceIds && opts.serviceIds.length > 0)",
    );
    expect(buildService).toContain("meta = { ...meta, keepUnchangedTargets: true };");
    // A reused/forwarded snapshot must not inherit another deploy's routing
    // provenance, or an explicit redeploy would stop recreating.
    expect(buildService).toContain(
      "keepUnchangedTargets: _oldKeepUnchangedTargets,",
    );
  });

  it("the smart redeploy's own subset counts as routed; explicit picks do not", () => {
    expect(buildService).toMatch(
      /keepUnchangedTargets:\s*!data\.refresh &&\s*!reuse &&\s*\(data\.keepUnchangedTargets \|\|\s*\(data\.smartRoute && !data\.serviceIds\?\.length\)\)/,
    );
  });

  it("reaches the compose deploy as keepUnchanged, scoped to targets", () => {
    expect(buildConfig).toContain("keepUnchangedTargets?: boolean;");
    expect(pipeline).toContain(
      "keepUnchanged: !!targetServiceIds && !!snapshot.keepUnchangedTargets,",
    );
  });

  it("lets the unchanged-external carry check run for routed targets", () => {
    // The check itself is unchanged: image-only, row/env/image unchanged.
    expect(deployService).toContain(
      "if (opts?.targetServiceIds && !opts.keepUnchanged) return false;",
    );
    expect(deployService).toContain("if (svc.build || !svc.image) return false;");
  });
});
