import { createHmac } from "node:crypto";
import {
  AppError,
  CLOUD_ACCOUNTS,
  cloudAccountDnsEnabled,
  cloudBackupProviderForCredential,
  cloudAccountBillingAccess,
  computeProviderForCredential,
  cloudAccountRegion,
  type ComputeProvider,
  type CredentialProvider,
} from "@repo/core";
import {
  cloudflareManagedReleases,
  buildCloudflare,
  cancelCloudflareBuild,
  awsAccountAccess,
  awsBackupStorage,
  awsManagedReleases,
  awsReleaseDelivery,
  awsComposeDelivery,
  awsComposeObservability,
  cancelComposeBuild,
  cancelReleaseBuild,
  removeAwsRelease,
  cloudFrontTraffic,
  cloudFrontDomains, type SiteDomainChange,
  awsMachineProvider,
  awsBilling,
  azureBilling,
  azureMachineProvider,
  googleMachineProvider,
  azureDnsClient,
  awsDnsClient,
} from "@repo/adapters/compute";
import { repos } from "@repo/db";
import { decodeCredentialSecrets } from "./credential.service";
import { env } from "../../config/env";
import { cloudflareBilling } from "../billing/cloudflare-billing";
import { cloudflareBackupStorage } from "../backup-destinations/cloudflare-r2";
import { cloudflareWorkerAccount } from "../compute/cloudflare-workers";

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

export function cloudAccount(
  provider: ComputeProvider,
  org: string,
  fields: Record<string, string>,
  secrets: Record<string, string>,
  region: string = cloudAccountRegion(provider, fields),
) {
  const billingAccess = cloudAccountBillingAccess(provider, fields);
  const administratorAccess = fields.administratorAccess ? fields.administratorAccess === "on" : undefined;
  switch (provider) {
    case "aws": {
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
        provider,
        verify: options.administratorAccess ? access.verify : machines.verify,
        compute: { kind: "vm" as const, ...machines },
        backups: () => awsBackupStorage(options),
        delivery: awsReleaseDelivery(options),
        composeDelivery: awsComposeDelivery(options),
        composeObservability: options.administratorAccess ? awsComposeObservability(options) : undefined,
        cancelCompose: (project:string,deployment:string,job?:string)=>cancelComposeBuild(options,project,deployment,job),
        releases: () => awsManagedReleases(options),
        hostingDomains: (project: string, domain: string, change?: SiteDomainChange) => cloudFrontDomains(options, project, domain, change, access),
        hostingTraffic: (project: string, domain: string, from: number, to: number) => cloudFrontTraffic(options, project, domain, from, to),
        cancelRelease: (project: string, deployment: string, buildId?: string) => cancelReleaseBuild(options, project, deployment, buildId),
        removeRelease: async (project: string, kind: "static" | "node" | "compose", progress?: (message: string) => Promise<void>, wipeVolumes?:boolean) => {
          const { releaseHostingDns } = await import("../dns/hosting-domain-dns");
          let checkedDistribution = false;
          await removeAwsRelease(options, project, kind, async (domain, aliases) => {
            await releaseHostingDns(org, project, domain, aliases);
            checkedDistribution = true;
          }, progress, wipeVolumes);
          // A retry can find the distribution already removed. Exact receipts
          // still identify the records left behind by a partial cleanup.
          if (!checkedDistribution) await releaseHostingDns(org, project);
        },
        billing: billingAccess === "account" ? () => awsBilling(options) : undefined,
        dns: cloudAccountDnsEnabled(fields) ? () => awsDnsClient(options) : undefined,
      };
    }
    case "gcp": {
      const machines = googleMachineProvider({ project: fields.projectId, serviceAccountKey: secrets.serviceAccountKey, administratorAccess, region });
      return { provider, verify: machines.verify, compute: { kind: "vm" as const, ...machines }, dns: undefined, billing: undefined };
    }
    case "azure": {
      const options = {
        administratorAccess,
        tenant: fields.tenantId,
        subscription: fields.subscriptionId,
        group: fields.resourceGroup,
        client: fields.clientId,
        secret: secrets.clientSecret,
      };
      const machines = azureMachineProvider(options);
      return {
        provider,
        verify: machines.verify,
        compute: { kind: "vm" as const, ...machines },
        billing:
          billingAccess === "resource-group" || billingAccess === "subscription"
            ? () => azureBilling(options, billingAccess === "subscription")
            : undefined,
        dns: cloudAccountDnsEnabled(fields) ? () => azureDnsClient(options) : undefined,
      };
    }
    case "cloudflare": {
      const workers = cloudflareWorkerAccount(fields.accountId, secrets.apiToken);
      return {
        provider,
        verify: workers.verify,
        compute: workers,
        backups: () => cloudflareBackupStorage(fields.accountId, secrets.apiToken),
        delivery: workers.managed.delivery,
        hostingDomains: workers.managed.domains,
        detachDomain: workers.managed.detach,
        hostingTraffic: workers.managed.traffic,
        async zoneTrafficAccess(project: string, domain: string, hostname: string) {
          const site = await workers.managed.domains(project, domain);
          const zoneId = site.zones[hostname];
          if (!zoneId || !site.aliases.includes(hostname))
            throw new AppError("The Worker no longer owns this hostname.", 409, "HOSTING_DOMAIN_CHANGED");
          return { token: secrets.apiToken, zoneId };
        },
        removeRelease: (project: string) => workers.managed.remove(project),
        cancelRelease: cancelCloudflareBuild,
        releases: () => cloudflareManagedReleases(workers.managed, buildCloudflare),
        dns: undefined,
        billing:
          billingAccess === "account"
            ? () => cloudflareBilling(workers.account, secrets.apiToken)
            : undefined,
      };
    }
  }
}

export async function resolveCloudAccount(
  org: string,
  credentialId: string | null,
  region?: string,
  capability: "compute" | "backups" = "compute",
) {
  const record = credentialId && (await repos.credential.findById(org, credentialId));
  const providerFor = capability === "backups" ? cloudBackupProviderForCredential : computeProviderForCredential;
  const provider = record && providerFor(record.provider, record.publicFields);
  const errorCode = capability === "backups" ? "BACKUP_CONNECTION_REQUIRED" : "COMPUTE_CONNECTION_REQUIRED";
  if (!record || record.status !== "active" || !provider)
    throw new AppError(
      capability === "backups"
        ? "Select an active backup connection in this organization."
        : "Select an active compute connection in this organization.",
      409,
      errorCode,
    );
  const secrets = decodeCredentialSecrets(record);
  if (!secrets)
    throw new AppError(
      "The cloud credential cannot be decrypted on this controller.",
      409,
      errorCode,
    );
  return {
    provider,
    record,
    capabilities: cloudAccount(provider, org, record.publicFields, secrets, region),
  };
}
