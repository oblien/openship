import { createHmac } from "node:crypto";
import {
  AppError,
  CLOUD_ACCOUNTS,
  cloudAccountDnsEnabled,
  type CredentialProvider,
} from "@repo/core";
import {
  awsAccountAccess,
  awsImports,
  awsBackupStorage,
  awsManagedReleases,
  awsReleaseDelivery,
  awsComposeDelivery,
  awsComposeObservability,
  cancelComposeBuild,
  cancelReleaseBuild,
  removeAwsRelease,
  cloudFrontTraffic,
  cloudFrontDomains,
  type SiteDomainChange,
  awsMachineProvider,
  awsBilling,
  awsDnsClient,
} from "@repo/adapters/compute";
import { env } from "../../../config/env";
import type { AccountOptions } from "../cloud-account";

const awsExternalId = (org: string) =>
  "openship-" +
  createHmac("sha256", env.BETTER_AUTH_SECRET)
    .update("aws-compute:" + org)
    .digest("hex");

export function cloudCredentialSetup(
  provider: CredentialProvider,
  organizationId: string,
): CredentialProvider {
  if (provider.id !== CLOUD_ACCOUNTS.aws.credential) return provider;
  const principal = env.OPENSHIP_AWS_PROVISIONER_ROLE_ARN;
  const externalId = awsExternalId(organizationId);
  const trust = principal ? `To use the controller, trust ${principal}. ` : "";
  const help = `${trust}Require sts:ExternalId ${externalId} in the deployment role’s trust policy.`;
  return {
    ...provider,
    awsTrust: { externalId, ...(principal && { principalArn: principal }) },
    fields: provider.fields.map((field) => (field.key === "roleArn" ? { ...field, help } : field)),
  };
}

/** Only the controller can grant a project access to a private network. */
function projectEgress(organizationId: string) {
  if (organizationId !== env.OPENSHIP_AWS_EGRESS_ORGANIZATION_ID) return;
  const projectId = env.OPENSHIP_AWS_EGRESS_PROJECT_ID;
  const arn = env.OPENSHIP_AWS_EGRESS_NETWORK_CONNECTOR_ARN;
  return projectId && arn ? { projectId, arn } : undefined;
}

export function awsAccount({
  org,
  fields,
  secrets,
  region,
  billingAccess,
  administratorAccess,
}: AccountOptions) {
  if (
    !!secrets.accessKeyId !== !!secrets.secretAccessKey ||
    (secrets.sessionToken && !secrets.accessKeyId)
  )
    throw new AppError(
      "Please enter both the source access key ID and secret access key. To use the OpenShip host’s AWS identity, clear all three source credential fields.",
      400,
      "COMPUTE_AWS_INPUT",
    );
  const options = {
    roleArn: fields.roleArn,
    region,
    externalId: awsExternalId(org),
    administratorAccess,
    source: secrets.accessKeyId
      ? {
          accessKeyId: secrets.accessKeyId,
          secretAccessKey: secrets.secretAccessKey,
          sessionToken: secrets.sessionToken,
        }
      : undefined,
  };
  const machines = awsMachineProvider(options);
  const access = awsAccountAccess(options);
  return {
    verify: options.administratorAccess ? access.verify : machines.verify,
    compute: { kind: "vm" as const, ...machines },
    imports: () => awsImports(options),
    backups: () => awsBackupStorage(options),
    delivery: awsReleaseDelivery(options),
    composeDelivery: awsComposeDelivery(options),
    composeObservability: options.administratorAccess
      ? awsComposeObservability(options)
      : undefined,
    cancelCompose: (project: string, deployment: string, job?: string) =>
      cancelComposeBuild(options, project, deployment, job),
    releases: () => awsManagedReleases(options, projectEgress(org)),
    hostingDomains: (project: string, domain: string, change?: SiteDomainChange) =>
      cloudFrontDomains(options, project, domain, change, access),
    hostingTraffic: (project: string, domain: string, from: number, to: number) =>
      cloudFrontTraffic(options, project, domain, from, to),
    cancelRelease: (project: string, deployment: string, buildId?: string) =>
      cancelReleaseBuild(options, project, deployment, buildId),
    removeRelease: async (
      project: string,
      kind: "static" | "node" | "compose",
      progress?: (message: string) => Promise<void>,
      wipeVolumes?: boolean,
    ) => {
      const { releaseHostingDns } = await import("../../dns/hosting-domain-dns");
      let checkedDistribution = false;
      await removeAwsRelease(
        options,
        project,
        kind,
        async (domain, aliases) => {
          await releaseHostingDns(org, project, domain, aliases);
          checkedDistribution = true;
        },
        progress,
        wipeVolumes,
      );
      // A retry can find the distribution already removed. Exact receipts
      // still identify the records left behind by a partial cleanup.
      if (!checkedDistribution) await releaseHostingDns(org, project);
    },
    billing: billingAccess === "account" ? () => awsBilling(options) : undefined,
    dns: cloudAccountDnsEnabled(fields) ? () => awsDnsClient(options) : undefined,
  };
}
