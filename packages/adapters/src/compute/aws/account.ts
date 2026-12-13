import { AssumeRoleCommand, STSClient } from "@aws-sdk/client-sts";
import { IAMClient, paginateListAttachedRolePolicies } from "@aws-sdk/client-iam";
import { AppError, AWS_ADMINISTRATOR_POLICY_ARN, AWS_IAM_ROLE_ARN } from "@repo/core";
import { randomBytes } from "node:crypto";

export interface AwsAccountOptions {
  roleArn: string;
  region: string;
  externalId: string;
  ignoreConfiguredEndpointUrls?: boolean;
  /** Older connections have no recorded administrator policy selection. */
  administratorAccess?: boolean;
  source?: { accessKeyId: string; secretAccessKey: string; sessionToken?: string };
}
export function awsAccountAccess(
  options: AwsAccountOptions,
  signal?: AbortSignal,
  session?: { name: string; policy: string },
) {
  const { roleArn, region, externalId } = options;
  const account = AWS_IAM_ROLE_ARN.exec(roleArn)?.[1];
  if (!account)
    throw new AppError("Enter a valid AWS deployment role ARN.", 400, "COMPUTE_AWS_INPUT");
  if (!/^[a-z]{2}-[a-z]+(?:-[a-z]+)?-\d+$/.test(region))
    throw new AppError("Enter a commercial AWS region.", 400, "COMPUTE_AWS_INPUT");
  const endpoint = { region, ignoreConfiguredEndpointUrls: options.ignoreConfiguredEndpointUrls };
  const assume = async (tenantBinding = externalId) => {
    const client = new STSClient({ ...endpoint, credentials: options.source });
    try {
      const { Credentials: result } = await client.send(
        new AssumeRoleCommand({
          RoleArn: roleArn,
          ExternalId: tenantBinding,
          RoleSessionName: session?.name ?? "openship-compute",
          ...(session && { Policy: session.policy }),
          DurationSeconds: 3600,
        }),
        { abortSignal: signal },
      );
      if (!result?.AccessKeyId || !result.SecretAccessKey || !result.SessionToken)
        throw new Error("AWS did not issue role credentials.");
      return {
        accessKeyId: result.AccessKeyId,
        secretAccessKey: result.SecretAccessKey,
        sessionToken: result.SessionToken,
        expiration: result.Expiration,
      };
    } finally {
      client.destroy();
    }
  };
  let current: Awaited<ReturnType<typeof assume>> | undefined;
  let pending: ReturnType<typeof assume> | undefined;
  const config = { ...endpoint, credentials: async () => {
    if (current && (!current.expiration || current.expiration.getTime() > Date.now() + 300_000)) return current;
    pending ??= assume().then(credentials => current = credentials).finally(() => { pending = undefined; });
    return pending;
  } };
  async function verifyTrust() {
    try {
      await assume("openship-" + randomBytes(32).toString("hex"));
    } catch (error) {
      if (error instanceof Error && error.name === "AccessDenied") return;
      throw error;
    }
    throw new AppError(
      "Require the organization’s exact external ID in the AWS trust policy.",
      403,
      "COMPUTE_ROLE_TRUST",
    );
  }
  async function hasAdministratorPolicy() {
    const client = new IAMClient(config);
    try {
      const pages = paginateListAttachedRolePolicies(
        { client, stopOnSameToken: true },
        { RoleName: roleArn.slice(roleArn.lastIndexOf("/") + 1) },
      );
      for await (const page of pages) {
        if (
          page.AttachedPolicies?.some((policy) => policy.PolicyArn === AWS_ADMINISTRATOR_POLICY_ARN)
        )
          return true;
      }
      return false;
    } catch (error) {
      if (
        !(error instanceof Error) ||
        !["AccessDenied", "AccessDeniedException"].includes(error.name)
      )
        throw error;
      throw new AppError(
        "Allow iam:ListAttachedRolePolicies on the workspace role so OpenShip can verify its access.",
        403,
        "AWS_ACCOUNT_POLICY",
      );
    } finally {
      client.destroy();
    }
  }
  return {
    account,
    config,
    async verify() {
      await config.credentials();
      if (!options.source || options.administratorAccess) await verifyTrust();
      if (options.administratorAccess === undefined) return;
      if ((await hasAdministratorPolicy()) !== options.administratorAccess)
        throw new AppError(
          options.administratorAccess
            ? "Attach the AWS AdministratorAccess managed policy to the workspace role, then verify again."
            : "Detach the AWS AdministratorAccess managed policy from the workspace role, then verify again.",
          403,
          "AWS_ACCOUNT_POLICY",
        );
    },
  };
}
