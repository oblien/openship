import { ACMClient } from "@aws-sdk/client-acm";
import type { CloudFormationClient } from "@aws-sdk/client-cloudformation";
import type { InitialSiteDomains } from "./index";
import { managedSiteCertificate } from "./certificates";
import { CloudFrontClient } from "@aws-sdk/client-cloudfront";
import { ensureStack, poll, readOwnedStack } from "./stacks";
import { readSiteDistribution, siteViewerSettings } from "./domains";
import { stackProgress, type StackWaitReporter } from "./stack-progress";
import { setSiteDefaultAccess, type httpTemplate, type staticTemplate } from "./templates";

export type InitialSiteCertificate = {
  hostnames: string[];
  certificate: Promise<string | undefined>;
  onFailure(error: unknown): void;
};

/** Only the first site can start validation without reconciling aliases on an existing distribution. */
export async function withInitialSiteDomains<T>(
  stacks: CloudFormationClient,
  name: string,
  projectId: string,
  domains: InitialSiteDomains | undefined,
  signal: AbortSignal,
  progress: (message: string) => void,
  publish: (signal: AbortSignal, initial?: InitialSiteCertificate) => Promise<T>,
) {
  if (!domains || (await readOwnedStack(stacks, name + "-site", projectId, signal)))
    return publish(signal);
  const acm = new ACMClient({ region: "us-east-1", credentials: stacks.config.credentials });
  const stop = new AbortController();
  const validation = AbortSignal.any([signal, stop.signal, AbortSignal.timeout(15 * 60_000)]);
  progress(
    "Preparing HTTPS for " + domains.hostnames.join(", ") + " alongside release publication",
  );
  const started = performance.now();
  const certificate = managedSiteCertificate(
    acm,
    projectId,
    domains.hostnames,
    domains.hostnames,
    undefined,
    validation,
    domains.writeValidation,
    progress,
  ).catch((error) => {
    // diagnostics-ignore: The domain callback owns certificate errors. Cancellation is expected on publish failure.
    if (!signal.aborted && !stop.signal.aborted) domains.onFailure(error);
    return undefined;
  }).finally(() => domains.measureCertificate?.(Math.round(performance.now() - started)));
  try {
    return await publish(signal, {
      hostnames: domains.hostnames,
      certificate,
      onFailure: domains.onFailure,
    });
  } finally {
    stop.abort();
    await certificate;
    acm.destroy();
  }
}

export async function publishSiteStack(
  stacks: CloudFormationClient,
  name: string,
  projectId: string,
  region: string,
  template: ReturnType<typeof staticTemplate | typeof httpTemplate | typeof import("../aws-compose/infra").siteTemplate>,
  signal: AbortSignal,
  progress: (message: string) => void,
  initial?: InitialSiteCertificate,
  certificateArn?: string,
  onWaiting?: StackWaitReporter,
) {
  const config = template.Resources.Distribution.Properties.DistributionConfig;
  if (initial && certificateArn) {
    const observe = stackProgress(stacks, region, progress);
    const distribution = template.Resources.Distribution;
    const secured = {
      ...distribution,
      Properties: {
        ...distribution.Properties,
        DistributionConfig: {
          ...config,
          ...siteViewerSettings(initial.hostnames, {
            ACMCertificateArn: certificateArn,
            SSLSupportMethod: "sni-only",
            MinimumProtocolVersion: "TLSv1.2_2021",
          }),
        },
      },
    };
    const first = { ...template, Resources: { ...template.Resources, Distribution: secured } };
    progress("Creating CloudFront with HTTPS for " + initial.hostnames.join(", "));
    let createdId: string | undefined;
    try {
      return await ensureStack(stacks, name, projectId, first, signal, {
        deleteOnFailure: true,
        observe: (stack, signal, token) => {
          createdId = stack.StackId;
          return observe(stack, signal, token);
        },
      });
    } catch (error) {
      signal.throwIfAborted();
      // Only retry a known alias/certificate rejection on a definitively removed first stack.
      const failedStack = createdId;
      if (
        !failedStack ||
        !/alias|certificate|CNAME/i.test(error instanceof Error ? error.message : "")
      )
        throw error;
      await poll(async () => {
        const stack = await readOwnedStack(stacks, failedStack, projectId, signal);
        if (!stack || stack.StackStatus === "DELETE_COMPLETE") return true;
        if (
          stack.StackStatus !== "DELETE_IN_PROGRESS" &&
          stack.StackStatus !== "ROLLBACK_IN_PROGRESS"
        )
          throw error;
        await observe(stack, signal);
      }, signal);
      initial.onFailure(error);
      progress("Publishing the default CloudFront address after the custom domain failed");
    }
  }

  return ensureStack(stacks, name, projectId, template, signal, {
    update: !initial,
    deleteOnFailure: Boolean(initial),
    observe: stackProgress(stacks, region, progress, undefined, onWaiting),
    prepareUpdate: async (existing) => {
      const edge = new CloudFrontClient({
        region: "us-east-1",
        credentials: stacks.config.credentials,
      });
      try {
        const { config: live } = await readSiteDistribution(stacks, edge, existing, signal);
        Object.assign(
          config,
          siteViewerSettings(live.Aliases?.Items ?? [], live.ViewerCertificate),
        );
        if (existing.Outputs?.some(o => o.OutputKey === "DefaultAddressDisabled" && o.OutputValue === "true"))
          setSiteDefaultAccess(template, false);
        return template;
      } finally {
        edge.destroy();
      }
    },
  });
}
