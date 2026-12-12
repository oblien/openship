import type { CloudFormationClient, Stack } from "@aws-sdk/client-cloudformation";
import type { S3Client } from "@aws-sdk/client-s3";
import type { AwsAccountOptions } from "../aws-account";
import type { ManagedReleaseRequest } from "../managed-release";
import { publishSiteStack, type InitialSiteCertificate } from "../aws-release/initial-site";
import { stackProgress } from "../aws-release/stack-progress";
import { ensureStack, reusableSite, type StackUpdatePolicy } from "../aws-release/stacks";
import { ensureComposeStorage } from "./build";
import { siteTemplate } from "./infra";
import { required } from "./infra-shared";

interface ComposeStackContext {
  stacks: CloudFormationClient;
  s3: S3Client;
  account: string;
  projectId: string;
  name: string;
  options: AwsAccountOptions;
  signal: AbortSignal;
  log?: (message: string) => void;
  report?: (message: string) => Promise<void>;
}

/** Deploys and live route edits share stack ownership, template storage and
 * publication. Each caller still checks the revision it is allowed to change. */
export function composeStacks(context: ComposeStackContext) {
  const { stacks, s3, account, projectId, name, options, signal, log = () => {}, report } = context;
  const waiting = (operation: string) =>
    report &&
    (async (seconds: number, resource?: string) => {
      const step =
        resource === "AWS::CloudFront::VpcOrigin"
          ? "Connecting CloudFront to the project's network"
          : resource === "AWS::CloudFront::Distribution"
            ? "Activating the public HTTPS address in CloudFront"
            : operation;
      await report(`${step} · ${Math.floor(seconds / 60)}m ${seconds % 60}s elapsed`);
    });

  function apply(
    suffix: string,
    template: object,
    operation: string,
    checks: StackUpdatePolicy,
  ) {
    return ensureStack(stacks, name + suffix, projectId, template, signal, {
      ...checks,
      update: true,
      observe: stackProgress(stacks, options.region, log, operation, waiting(operation)),
      templateStorage: async () => {
        const storage = await ensureComposeStorage(options, projectId, name, signal, log, stacks);
        return { bucket: storage.Bucket, s3, account };
      },
    });
  }

  async function publishSite(
    foundation: Record<string, string>,
    existing?: Stack,
    initial?: InitialSiteCertificate,
    measure?: ManagedReleaseRequest["onPhaseMeasured"],
  ) {
    const template = siteTemplate(name, foundation);
    const reuse = reusableSite(existing, template.Outputs.DeliveryConfig.Value);
    if (reuse) {
      log("Reusing the existing CloudFront distribution");
      return reuse.Domain;
    }
    const certificate = await initial?.certificate;
    const started = performance.now();
    const operation = "Connecting CloudFront to the project's load balancer";
    log(operation);
    await report?.(operation);
    const site = await publishSiteStack(
      stacks,
      name + "-site",
      projectId,
      options.region,
      template,
      signal,
      log,
      initial,
      certificate,
      waiting(operation),
    );
    measure?.("edgePublish", Math.round(performance.now() - started));
    return required(site, "Domain");
  }

  return { apply, publishSite };
}
