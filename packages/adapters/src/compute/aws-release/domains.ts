import { CloudFormationClient, type Stack } from "@aws-sdk/client-cloudformation";
import {
  CloudFrontClient,
  GetDistributionCommand,
  UpdateDistributionCommand,
  type ViewerCertificate,
} from "@aws-sdk/client-cloudfront";
import { ACMClient } from "@aws-sdk/client-acm";
import { findSiteCertificate, managedSiteCertificate } from "./certificates";
import type { SiteDomainChange } from "../managed-release";
import { AppError } from "@repo/core";
import { awsAccountAccess, type AwsAccountOptions } from "../aws-account";
import { awsReleaseName } from "./remove";
import { setSiteDefaultAccess, type ViewerTemplate } from "./templates";
import { deployedTemplate, ensureStack, publishedSiteStack, readOwnedStack, siteDistributionId, stackOutputs } from "./stacks";

export async function readSiteDistribution(
  stacks: CloudFormationClient,
  edge: CloudFrontClient,
  stack: Stack,
  signal: AbortSignal,
) {
  const opts = { abortSignal: signal };
  const id = await siteDistributionId(stacks, stack, signal);
  const { Distribution: distribution, ETag: revision } = await edge.send(
    new GetDistributionCommand({ Id: id }),
    opts,
  );
  const domain = stack.Outputs?.find((o) => o.OutputKey === "Domain")?.OutputValue;
  if (
    !domain ||
    distribution?.DomainName !== domain ||
    !distribution.DistributionConfig ||
    !revision
  )
    throw new Error("The distribution does not match the project's published domain.");
  return {
    id,
    domain,
    config: distribution.DistributionConfig,
    revision,
    pending: distribution.Status !== "Deployed",
  };
}

/** CloudFormation and CloudFront use different casing for the same certificate fields. */
export function siteViewerSettings(aliases: string[], cert?: ViewerCertificate) {
  if (!cert?.ACMCertificateArn && !cert?.IAMCertificateId) {
    if (aliases.length)
      throw new Error("CloudFront did not return a certificate for the existing aliases.");
    return {};
  }
  return {
    Aliases: aliases,
    ViewerCertificate: {
      ...(cert.ACMCertificateArn
        ? { AcmCertificateArn: cert.ACMCertificateArn }
        : { IamCertificateId: cert.IAMCertificateId }),
      SslSupportMethod: cert.SSLSupportMethod,
      MinimumProtocolVersion: cert.MinimumProtocolVersion,
    },
  };
}

export async function cloudFrontDomains(
  options: AwsAccountOptions,
  projectId: string,
  hostname: string,
  change?: SiteDomainChange,
  { config, account } = awsAccountAccess(options),
) {
  const stacks = new CloudFormationClient(config);
  const edge = new CloudFrontClient({ ...config, region: "us-east-1" });
  const certificates = new ACMClient({ ...config, region: "us-east-1" });
  const signal = change?.validation?.signal ?? AbortSignal.timeout(change?.defaultAddress ? 15 * 60_000 : 25_000);
  try {
    const name = awsReleaseName(options, projectId);
    const stack = await publishedSiteStack(stacks, name, projectId, hostname, signal);
    const site = await readSiteDistribution(stacks, edge, stack, signal);
    const aliases = site.config.Aliases?.Items ?? [];
    const viewer = site.config.ViewerCertificate;
    const services = site.config.Origins?.Items?.some(origin => origin.VpcOriginConfig)
      ? await readOwnedStack(stacks, name + "-services", projectId, signal)
      : undefined;
    const state = {
      defaultAddressDisabled: stackOutputs(services ?? stack).DefaultAddressDisabled === "true",
      domain: site.domain,
      aliases,
      revision: site.revision,
      pending: site.pending,
      certificateSetup: {
        kind: "acm" as const,
        consoleUrl:
          "https://us-east-1.console.aws.amazon.com/acm/home?region=us-east-1#/certificates/list",
      },
      consoleUrl:
        "https://console.aws.amazon.com/cloudfront/v4/home#/distributions/" +
        encodeURIComponent(site.id),
    };
    if (!change) return state;
    const requested = change.hostnames;
    const names = [...new Set([...aliases, ...requested])];
    if (!change.beforeDetach && !change.defaultAddress && names.length === aliases.length) return state;
    if (
      site.pending ||
      stack.StackStatus?.endsWith("_IN_PROGRESS") ||
      change.revision !== site.revision
    )
      throw new AppError(
        "CloudFront is updating or the distribution changed. Refresh and try again.",
        409,
        "HOSTING_DOMAIN_CHANGED",
      );
    if (change.defaultAddress) {
      const { enabled, primary, compose } = change.defaultAddress;
      if (!enabled && (!primary || !aliases.includes(primary)))
        throw new AppError("Connect a primary domain before removing the default route.", 409);
      if (!!compose !== !!services || requested.length !== 1 || requested[0] !== site.domain)
        throw new AppError("Refresh the project before changing this route.", 409);
      if (state.defaultAddressDisabled === !enabled) return state;
      if (compose) {
        // Only the live routes, never saved edits that have not been deployed.
        const { updateComposeRoutes } = await import("../aws-compose/reroute");
        await updateComposeRoutes(options, {
          project: projectId, resource: compose.resource, revision: compose.revision, url: "https://" + site.domain,
        }, {
          routes: compose.routes, defaultAddressEnabled: enabled, sharedPrimary: primary,
          distributionRevision: site.revision, progress: async () => {},
          releaseDns: async () => { throw new Error("Cannot withdraw a distribution during a domain edit."); },
        });
      } else {
        await ensureStack(stacks, stack.StackId!, projectId, {}, signal, {
          update: true, requireExisting: true,
          prepareUpdate: async current => {
            if (current.StackId !== stack.StackId || current.LastUpdatedTime?.getTime() !== stack.LastUpdatedTime?.getTime())
              throw new AppError("The active site changed. Refresh and try again.", 409);
            const template = await deployedTemplate<ViewerTemplate>(stacks, stack.StackId!, signal);
            const live = await readSiteDistribution(stacks, edge, current, signal);
            if (live.pending || live.revision !== site.revision)
              throw new AppError("The distribution changed. Refresh and try again.", 409);
            setSiteDefaultAccess(template, enabled);
            const config = template.Resources.Distribution.Properties.DistributionConfig as Record<string, unknown>;
            delete config.Aliases;
            delete config.ViewerCertificate;
            Object.assign(config, siteViewerSettings(aliases, viewer));
            return template;
          },
        });
      }
      return { ...state, defaultAddressDisabled: !enabled };
    }
    if (change.beforeDetach) {
      const [removed] = requested;
      if (requested.length !== 1 || !aliases.includes(removed) || removed === site.domain)
        throw new AppError("This domain is no longer attached to the distribution.", 409);
      const remaining = aliases.filter(alias => alias !== removed);
      await change.beforeDetach();
      const result = await edge.send(new UpdateDistributionCommand({
        Id: site.id, IfMatch: site.revision,
        DistributionConfig: {
          ...site.config,
          Aliases: remaining.length ? { Quantity: remaining.length, Items: remaining } : { Quantity: 0 },
          ViewerCertificate: remaining.length ? viewer : { CloudFrontDefaultCertificate: true },
        },
      }), { abortSignal: signal });
      return { ...state, aliases: remaining, revision: result.ETag ?? site.revision, pending: true };
    }
    const certificateStarted = performance.now();
    const arn =
      change.certificateRef ||
      (change.validation
        ? await managedSiteCertificate(
            certificates, projectId, names, requested, viewer?.ACMCertificateArn, signal,
            change.validation.write, change.validation.progress, change.withMutation,
          )
            .finally(() => change.validation?.measureCertificate?.(Math.round(performance.now() - certificateStarted)))
        : await findSiteCertificate(certificates, names, viewer?.ACMCertificateArn, signal));
    if (
      !arn ||
      !new RegExp("^arn:aws:acm:us-east-1:" + account + ":certificate/[a-f0-9-]{36}$").test(arn)
    )
      throw new AppError(
        "Choose an issued ACM certificate in us-east-1 from the connected account.",
        400,
        "HOSTING_CERTIFICATE_REQUIRED",
      );
    const previousCustomCertificate =
      viewer?.ACMCertificateArn || viewer?.IAMCertificateId ? viewer : undefined;
    const update = () => edge.send(
      new UpdateDistributionCommand({
        Id: site.id,
        IfMatch: site.revision,
        DistributionConfig: {
          ...site.config,
          Aliases: { Quantity: names.length, Items: names },
          ViewerCertificate:
            arn === viewer?.ACMCertificateArn
              ? viewer
              : {
                  ACMCertificateArn: arn,
                  SSLSupportMethod: previousCustomCertificate?.SSLSupportMethod ?? "sni-only",
                  MinimumProtocolVersion: previousCustomCertificate?.MinimumProtocolVersion ?? "TLSv1.2_2021",
                },
        },
      }),
      { abortSignal: signal },
    );
    const result = await (change.withMutation ? change.withMutation(update) : update());
    return { ...state, aliases: names, revision: result.ETag ?? site.revision, pending: true };
  } finally {
    certificates.destroy();
    edge.destroy();
    stacks.destroy();
  }
}
