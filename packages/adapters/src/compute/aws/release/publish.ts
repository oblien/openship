import { diagnostics } from "@repo/core/diagnostics";
import { STACKS, type StackDefinition } from "@repo/core";
import type { CloudFormationClient } from "@aws-sdk/client-cloudformation";
import { GetWebFunctionEndpointCommand, GetWebFunctionRevisionCommand, type LambdaWebClient } from "@aws-sdk/client-lambda-web";
import {
  S3Client,
  CopyObjectCommand,
  ListObjectsV2Command,
  HeadObjectCommand,
  GetObjectCommand,
} from "@aws-sdk/client-s3";
import type { AwsReleaseRequest } from "./index";
import { httpTemplate, immutableSiteAsset, staticTemplate, storageTemplate } from "./templates";
import { stackProgress } from "./stack-progress";
import { ensureStack, poll, readOwnedStack, reusableSite } from "./stacks";
import { ensureReleaseStore, writeReleaseKey, stagePageCacheRelease, restorePageCacheRelease } from "./page-cache-store";
import { publishSiteStack, type InitialSiteCertificate } from "./initial-site";
import { publishWebFunction, retireReleaseEndpoint } from "./lambda";

function releaseStack(id: unknown): StackDefinition | undefined {
  return typeof id === "string" && Object.hasOwn(STACKS, id)
    ? STACKS[id as keyof typeof STACKS]
    : undefined;
}

export async function publishRelease(
  request: AwsReleaseRequest,
  stacks: CloudFormationClient,
  lambda: LambdaWebClient,
  s3: S3Client,
  bucket: string,
  role: string | undefined,
  release: string,
  name: string,
  region: string,
  signal: AbortSignal,
  assetDistribution?: string,
  workspace = release,
  initial?: InitialSiteCertificate,
  egressNetworkConnectorArn?: string,
) {
  const { projectId, instructions, progress } = request;
  const opts = { abortSignal: signal };
  const staging = "staging/" + workspace + "/";
  const published = "published/" + release + "/";
  const stack = releaseStack(instructions.stack);
  const copy = async (sourceKey: string, key: string, immutable = false) => {
    try {
      const copied = await s3.send(
        new CopyObjectCommand({
          Bucket: bucket,
          Key: key,
          ...(immutable && { IfNoneMatch: "*" }),
          CopySource: bucket + "/" + sourceKey.split("/").map(encodeURIComponent).join("/"),
        }),
        opts,
      );
      return copied.VersionId;
    } catch (error) {
      if (!immutable || !(error instanceof Error) || error.name !== "PreconditionFailed")
        throw error;
      const [existing, staged] = await Promise.all(
        [key, sourceKey].map((Key) =>
          s3.send(new HeadObjectCommand({ Bucket: bucket, Key, ChecksumMode: "ENABLED" }), opts),
        ),
      );
      const sameChecksum =
        existing.ChecksumCRC64NVME && existing.ChecksumCRC64NVME === staged.ChecksumCRC64NVME;
      if (!sameChecksum && (!existing.ETag || existing.ETag !== staged.ETag))
        throw new Error(
          "An immutable browser asset changed at " +
            key +
            ". Build with content-hashed file names.",
        );
    }
  };
  const promoteFiles = async (prefix: string, target: string, immutable = false) => {
    let token: string | undefined;
    let htmlPages = 0;
    do {
      const page = await s3.send(
        new ListObjectsV2Command({ Bucket: bucket, Prefix: prefix, ContinuationToken: token }),
        opts,
      );
      const files = (page.Contents ?? []).flatMap((obj) =>
        obj.Key?.startsWith(prefix) && obj.Key.length > prefix.length
          ? [obj.Key.slice(prefix.length)]
          : [],
      );
      htmlPages += files.filter((file) => file.endsWith(".html")).length;
      if (files.length)
        progress(
          `Copying ${files.length} static file${files.length === 1 ? "" : "s"} into the release`,
        );
      for (let i = 0; i < files.length; i += 12)
        await Promise.all(
          files.slice(i, i + 12).map((file) => {
            if (
              instructions.kind === "static" &&
              stack?.staticRouting === "spa" &&
              immutableSiteAsset.test("/" + file)
            )
              return copy(prefix + file, "published/shared-assets/" + file, true);
            return copy(prefix + file, target + file, immutable);
          }),
        );
      token = page.NextContinuationToken;
    } while (token);
    return htmlPages;
  };
  const observePrevious = stackProgress(stacks, region, progress, "waiting for the previous site operation");
  const readSite = async () => (await poll(async () => {
    const site = await readOwnedStack(stacks, name + "-site", projectId, signal);
    if (site?.StackStatus?.endsWith("_IN_PROGRESS")) {
      await observePrevious(site, signal);
      return;
    }
    return { site };
  }, signal)).site;
  const deliver = async (template: ReturnType<typeof staticTemplate | typeof httpTemplate>) => {
    const arn = await initial?.certificate;
    signal.throwIfAborted();
    progress("Publishing the public URL · waiting for CloudFront edge locations");
    const started = performance.now();
    const delivery = await publishSiteStack(stacks, name + "-site", projectId, region, template,
      signal, progress, initial, arn)
      .finally(() => request.onPhaseMeasured?.("edgePublish", Math.round(performance.now() - started)));
    if (!delivery.Domain) throw new Error("CloudFront did not return a distribution domain.");
    return delivery;
  };
  if (instructions.kind === "node") {
    progress("Copying the serverless package from S3 staging");
    const version = await copy(staging + "app.zip", published + "app.zip");
    if (!version || !role)
      throw new Error("Lambda requires a versioned deployment package and an execution role.");
    let mount: string | undefined;
    // The built app can be Next.js even when the saved project is generic Node.
    // Older descriptors use the framework recorded in the deployment snapshot.
    const descriptor = await s3
      .send(
        new GetObjectCommand({
          Bucket: bucket,
          Key: staging + "delivery.json",
          Range: "bytes=0-1023",
        }),
        opts,
      )
      .catch((error) => {
        if (error instanceof Error && error.name === "NoSuchKey") return undefined;
        throw error;
      });
    if (descriptor) {
      const { base, framework } = JSON.parse(await descriptor.Body!.transformToString());
      const builtStack = framework === undefined ? stack : releaseStack(framework);
      const browser = builtStack?.serverOutput?.immutableAssets;
      if (!browser)
        throw new Error("Unrecognized framework in the built browser asset descriptor.");
      if (
        typeof base !== "string" ||
        base.length > 160 ||
        !/^(?:\/[a-zA-Z0-9_~.-]+)*$/.test(base) ||
        base.split("/").some((s) => s === "." || s === "..")
      )
        throw new Error("Invalid browser asset base path in the built release.");
      mount = base + browser.urlPath;
      await promoteFiles(staging + "browser/", "cdn" + mount + "/", true);
    }
    const cached = instructions.pageCache === true;
    const previousSite = await readSite();
    async function allowBrowserAssets(distributionId?: string) {
      if (!distributionId) throw new Error("CloudFront did not return its distribution ID.");
      if (distributionId !== assetDistribution) {
        await ensureStack(
          stacks,
          name,
          projectId,
          storageTemplate(true, name, distributionId),
          signal,
          { update: true },
        );
        assetDistribution = distributionId;
      }
    }
    // For a live site, authorize the existing distribution before enabling any new
    // browser-asset behavior. A first publication learns the ID from stack creation.
    const existingDistribution = previousSite?.Outputs?.find(
      (o) => o.OutputKey === "DistributionId",
    )?.OutputValue;
    if (mount && existingDistribution) await allowBrowserAssets(existingDistribution);
    const cacheEnabled = (key: string | undefined) => key === "PageCacheStoreArn" || key === "PageCacheRelease";
    const wasCached = !!previousSite?.Outputs?.some(o => cacheEnabled(o.OutputKey));
    const endpoint = cached ? "pages" : "live";
    const otherEndpoint = cached ? "live" : "pages";
    // Retain the cutover receipt so a restart after CloudFront switches can finish cleanup.
    let retire: "live" | "pages" | undefined =
      previousSite &&
      (wasCached !== cached ||
        previousSite.Outputs?.some(
          (o) => o.OutputKey === "RetiredEndpoint" && o.OutputValue === otherEndpoint,
        ))
        ? otherEndpoint
        : undefined;
    let cacheReceipt: Awaited<ReturnType<typeof stagePageCacheRelease>> | undefined;
    const prepareCache = async (cacheSignal = signal) => {
      progress("Preparing the CloudFront page cache store");
      const started = performance.now();
      cacheReceipt = await stagePageCacheRelease(stacks, name, projectId, release, cacheSignal, progress);
      request.onPhaseMeasured?.("edgeCache", Math.round(performance.now() - started));
    };
    // A mode change prepares a second origin. Acquire the cache generation before creating it.
    if (previousSite && cached && !wasCached) await prepareCache();
    // On a new site these resources have no live traffic and can provision concurrently.
    const cacheController = new AbortController();
    const firstCache = cached && !previousSite
      ? prepareCache(AbortSignal.any([signal, cacheController.signal])).then(() => ({ ok: true as const }), error => {
          // diagnostics-ignore: Cache preparation runs concurrently. Its caller handles the rejection after publishing.
          return { ok: false as const, error };
        })
      : undefined;
    progress("Publishing the Lambda revision");
    const publication = await publishWebFunction(
      lambda,
      name,
      projectId,
      release,
      bucket,
      published + "app.zip",
      version,
      role,
      request.runtimeEnv,
      signal,
      async (origin) => {
        // A prior successful switch may have been interrupted before retiring its origin.
        if (retire && wasCached === cached) {
          try {
            await retireReleaseEndpoint(lambda, name, retire, signal);
            retire = undefined;
          } catch {
            diagnostics.warn("aws-release", "Previous Lambda endpoint cleanup remains pending.");
            // Preserve the receipt if cleanup is temporarily unavailable.
          }
        }
        if (firstCache) {
          const prepared = await firstCache;
          if (!prepared.ok) throw prepared.error;
        } else if (cached && !cacheReceipt) await prepareCache();
        const template = httpTemplate(
          bucket,
          region,
          origin,
          mount,
          cacheReceipt?.storeArn,
          retire,
        );
        const reuse = reusableSite(previousSite, template.Outputs.DeliveryConfig.Value);
        if (reuse) {
          progress("Reusing the existing CloudFront distribution");
        }
        const delivery = reuse ?? await deliver(template).catch(async (error) => {
          const rejected =
            error instanceof Error &&
            ["AccessDenied", "AccessDeniedException", "ValidationError"].includes(error.name);
          if (rejected && previousSite && wasCached !== cached && !signal.aborted) {
            // Remove a failed candidate only when CloudFormation confirms the previous origin
            // is still serving. An interrupted update is reconciled by the publication retry.
            try {
              const active = await readOwnedStack(stacks, name + "-site", projectId, signal);
              if (
                active &&
                ["CREATE_COMPLETE", "UPDATE_COMPLETE", "UPDATE_ROLLBACK_COMPLETE"].includes(
                  active.StackStatus ?? "",
                ) &&
                !!active.Outputs?.some(o => cacheEnabled(o.OutputKey)) === wasCached
              ) {
                await retireReleaseEndpoint(lambda, name, endpoint, signal);
              }
            } catch {
              diagnostics.warn("aws-release", "Could not confirm candidate Lambda endpoint cleanup.");
              progress("Could not confirm cleanup of the candidate Lambda endpoint.");
            }
          }
          throw error;
        });
        if (mount) await allowBrowserAssets(delivery.DistributionId);
        if (wasCached === cached) progress("Activating the Lambda revision behind CloudFront");
        return "https://" + delivery.Domain;
      },
      endpoint,
      wasCached !== cached,
      progress,
      egressNetworkConnectorArn,
    ).catch(async error => {
      if (wasCached && cached && cacheReceipt?.writtenETag && cacheReceipt.previous) {
        const cleanup = AbortSignal.timeout(15_000);
        try {
          const info = await lambda.send(new GetWebFunctionEndpointCommand({ functionName: name, endpointName: endpoint }), { abortSignal: cleanup });
          const serving = info.revisionWeights?.find(w => w.weight === 100)?.revisionId;
          if (serving && info.state === "Active" && info.updateStatus !== "InProgress") {
            const revision = await lambda.send(new GetWebFunctionRevisionCommand({ functionName: name, revisionId: serving }), { abortSignal: cleanup });
            if (revision.description === cacheReceipt.previous)
              await restorePageCacheRelease(stacks, cacheReceipt, cleanup);
          }
        } catch {
          diagnostics.warn("aws-release", "Could not confirm the serving cache generation.");
          progress("Could not confirm the serving cache generation. Lambda checks the generation before sharing HTML.");
        }
      }
      throw error;
    }).finally(async () => {
      cacheController.abort();
      await firstCache;
    });
    if (retire) {
      await retireReleaseEndpoint(lambda, name, retire, signal).catch(() => {
        diagnostics.warn("aws-release", "Deferring release endpoint cleanup until the next deployment.");
        progress(
          "The release is live. OpenShip will retry retiring the previous Lambda endpoint on the next deployment.",
        );
      });
    }
    return publication;
  }
  progress("Checking the static site entry point in S3 staging");
  await s3.send(new HeadObjectCommand({ Bucket: bucket, Key: staging + "index.html" }), opts);
  const htmlPages = await promoteFiles(staging, published);
  const clientApp = stack?.staticRouting === "spa";
  const site = await readSite();
  let storeStarted = performance.now();
  let storeMs = 0;
  const storeArn = await ensureReleaseStore(stacks, name, projectId, signal, progress);
  const template = staticTemplate(bucket, region, storeArn);
  const target = JSON.stringify({ release, spa: htmlPages === 1 && clientApp, sharedAssets: clientApp });
  let delivery = reusableSite(site, template.Outputs.DeliveryConfig.Value);
  let activeTarget;
  if (delivery) {
    progress("Reusing the existing CloudFront distribution");
  } else {
    // The edge function needs a valid target on its very first request. Keep an existing
    // target serving until the new infrastructure is deployed, including on migration retries.
    const usesStore = site?.Outputs?.some(o => o.OutputKey === "StaticReleaseStoreArn" && o.OutputValue === storeArn);
    const seeded = await writeReleaseKey(stacks, storeArn, "static", target, signal, usesStore);
    activeTarget = usesStore && seeded.previous !== undefined ? seeded.previous : target;
    storeMs = performance.now() - storeStarted;
    delivery = await deliver(template);
    storeStarted = performance.now();
  }
  if (delivery.StaticReleaseStoreArn !== storeArn) throw new Error("CloudFront did not confirm the release store.");
  if (activeTarget !== target) {
    progress("Activating the static release in CloudFront");
    await writeReleaseKey(stacks, storeArn, "static", target, signal);
  }
  request.onPhaseMeasured?.("edgeCache", Math.round(storeMs + performance.now() - storeStarted));
  return { url: "https://" + delivery.Domain, resource: name + "-site", revision: release };
}
