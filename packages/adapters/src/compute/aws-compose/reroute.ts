import { isDeepStrictEqual } from "node:util";
import { CloudFormationClient, type Stack } from "@aws-sdk/client-cloudformation";
import { CloudFrontClient } from "@aws-sdk/client-cloudfront";
import { EC2Client } from "@aws-sdk/client-ec2";
import { AppError, type AwsComposeRoute } from "@repo/core";
import { awsAccountAccess, type AwsAccountOptions } from "../aws-account";
import { awsReleaseName, removeReleaseSite } from "../aws-release/remove";
import { readSiteDistribution } from "../aws-release/domains";
import { deleteOwnedStack, readOwnedStack, stackOutputs } from "../aws-release/stacks";
import { releaseStorage } from "../aws-release/storage";
import { composeStacks } from "./stacks";
import {
  addOrigin,
  assertFoundationUpdate,
  cloudFrontOriginPrefix,
  removeOrigin,
} from "./infra-foundation";
import { setServiceRoutes } from "./infra-services";
import type { Template } from "./infra-shared";
import { deployedTemplate } from "./scope";

export type RouteUpdate = {
  routes: AwsComposeRoute[];
  distributionRevision?: string;
  defaultAddressEnabled?: boolean;
  sharedPrimary?: string;
  progress: (message: string) => Promise<void>;
  releaseDns: (target: string, aliases: string[]) => Promise<void>;
};

function stable(stack?: Stack) {
  if (
    !stack?.StackId ||
    !["CREATE_COMPLETE", "UPDATE_COMPLETE", "UPDATE_ROLLBACK_COMPLETE"].includes(
      stack.StackStatus ?? "",
    )
  )
    throw new AppError("Wait for AWS to finish updating the project, then retry routing.", 409);
  return stack.StackId;
}

/** Change only the active stack's ingress. No source checkout, image build,
 * environment binding, migration or schedule submission is involved. */
export async function updateComposeRoutes(
  options: AwsAccountOptions,
  release: { project: string; resource: string; revision: string; url: string },
  { routes, progress, releaseDns, distributionRevision, defaultAddressEnabled, sharedPrimary }: RouteUpdate,
) {
  if (!options.administratorAccess)
    throw new AppError(
      "Routing requires the AWS administrator connection used by this project.",
      403,
    );
  const signal = AbortSignal.timeout(45 * 60_000);
  const { config, account } = awsAccountAccess(options, signal);
  const { project } = release;
  const name = awsReleaseName(options, project);
  const stacks = new CloudFormationClient(config);
  const edge = new CloudFrontClient({ ...config, region: "us-east-1" });
  const ec2 = new EC2Client(config);
  const s3 = releaseStorage(config);
  const infrastructure = composeStacks({
    stacks,
    s3,
    account,
    projectId: project,
    name,
    options,
    signal,
    report: progress,
  });
  const read = (suffix: string) => readOwnedStack(stacks, name + suffix, project, signal);
  const mismatch = () =>
    new AppError(
      "AWS routing no longer matches the active release. Refresh the project and retry.",
      409,
    );
  const apply = async (suffix: string, previous: Stack, template: Template, operation: string) => {
    await progress(operation);
    return infrastructure.apply(suffix, template, operation, {
      requireExisting: true,
      prepareUpdate: async (current) => {
        if (
          stable(current) !== previous.StackId ||
          current.LastUpdatedTime?.getTime() !== previous.LastUpdatedTime?.getTime()
        )
          throw mismatch();
        return template;
      },
    });
  };
  try {
    const [data, services, site] = await Promise.all([
      read("-data"),
      read("-services"),
      read("-site"),
    ]);
    if (
      !data ||
      !services ||
      stackOutputs(data).ClusterArn !== release.resource ||
      stackOutputs(services).Revision !== release.revision
    )
      throw mismatch();
    const dataId = stable(data);
    const servicesId = stable(services);
    let foundation = stackOutputs(data);
    const failedCreation = !release.url && site?.StackStatus === "ROLLBACK_COMPLETE";
    if (site && !failedCreation) stable(site);
    const distribution =
      site && !failedCreation ? await readSiteDistribution(stacks, edge, site, signal) : undefined;
    if (
      distribution &&
      (!foundation.AlbArn ||
        (release.url && new URL(release.url).hostname !== distribution.domain) ||
        !distribution.config.Origins?.Items?.some(
          (origin) =>
            origin.DomainName === foundation.AlbDnsName && origin.VpcOriginConfig?.VpcOriginId,
        ))
    )
      throw mismatch();
    if (distribution?.pending)
      throw new AppError("CloudFront is still updating. Retry after propagation finishes.", 409);
    if (distribution && !routes.length && distribution.revision !== distributionRevision)
      throw new AppError(
        "The connected domains changed. Review them again before removing public access.",
        409,
      );
    const aliases = new Set(distribution?.config.Aliases?.Items ?? []);
    if (routes.some((route) => route.hostnames?.some((host) => !aliases.has(host))))
      throw new AppError(
        "Connect the domain to this project before assigning it to a service.",
        409,
      );
    if (routes.length && release.url && !distribution) throw mismatch();
    if (defaultAddressEnabled !== undefined && (!distribution || distributionRevision !== distribution.revision))
      throw mismatch();
    const blockDefault = defaultAddressEnabled === undefined
      ? stackOutputs(services).DefaultAddressDisabled === "true"
      : !defaultAddressEnabled;
    if (blockDefault && routes.length && (!sharedPrimary || !aliases.has(sharedPrimary)))
      throw new AppError("Choose an active shared custom domain before disabling the default address.", 409);
    const template = await deployedTemplate(stacks, servicesId, signal);
    if (template.Outputs.Revision?.Value !== release.revision) throw mismatch();
    if (failedCreation) await deleteOwnedStack(stacks, site!.StackId!, project, signal);
    // If first publication fails, restore the private templates. Never undo
    // another rollout, or delete a distribution after an ambiguous AWS response.
    const fresh = routes.length && !foundation.AlbArn && !release.url;
    const original = fresh
      ? {
          network: await deployedTemplate(stacks, dataId, signal),
          services: structuredClone(template),
        }
      : undefined;
    if (original) {
      const network = structuredClone(original.network);
      addOrigin(network, await cloudFrontOriginPrefix(ec2, signal));
      assertFoundationUpdate(foundation, network);
      foundation = await apply(
        "-data",
        data,
        network,
        "Setting up one load balancer for this project’s public apps",
      );
    }
    try {
      setServiceRoutes(template, foundation, routes, blockDefault);
      await apply(
        "-services",
        services,
        template,
        routes.length
          ? "Updating routes and checking service health"
          : "Disconnecting public traffic from the services",
      );
      if (!routes.length) {
        if (site && !failedCreation)
          await removeReleaseSite(
            stacks,
            name,
            project,
            signal,
            progress,
            async (target, names) => {
              if (
                distribution?.domain !== target ||
                names.length !== aliases.size ||
                names.some((host) => !aliases.has(host))
              )
                throw mismatch();
              await releaseDns(target, names);
            },
          );
        if (foundation.AlbArn) {
          const network = await deployedTemplate(stacks, dataId, signal);
          removeOrigin(network);
          assertFoundationUpdate(foundation, network, true);
          await apply("-data", data, network, "Removing the unused load balancer");
        }
        return { url: "" };
      }
      if (distribution) return { url: "https://" + distribution.domain };
      const domain = await infrastructure.publishSite(foundation);
      return { url: "https://" + domain };
    } catch (error) {
      if (!original) throw error;
      try {
        const [currentData, currentServices, currentSite] = await Promise.all([
          read("-data"),
          read("-services"),
          read("-site"),
        ]);
        if (
          !currentData ||
          !currentServices ||
          stable(currentData) !== dataId ||
          stable(currentServices) !== servicesId ||
          stackOutputs(currentData).AlbArn !== foundation.AlbArn ||
          stackOutputs(currentServices).Revision !== release.revision
        )
          throw mismatch();
        if (currentSite) {
          if (currentSite.StackStatus !== "ROLLBACK_COMPLETE" || !currentSite.StackId)
            throw mismatch();
          await deleteOwnedStack(stacks, currentSite.StackId, project, signal);
        }
        const deployed = await deployedTemplate(stacks, servicesId, signal);
        if (!isDeepStrictEqual(deployed, original.services)) {
          if (!isDeepStrictEqual(deployed, template)) throw mismatch();
          await apply(
            "-services",
            currentServices,
            original.services,
            "Restoring private service access",
          );
        }
        const network = await deployedTemplate(stacks, dataId, signal);
        removeOrigin(network);
        if (!isDeepStrictEqual(network, original.network)) throw mismatch();
        assertFoundationUpdate(stackOutputs(currentData), network, true);
        await apply("-data", currentData, network, "Restoring the previous private network");
      } catch {
        throw new AppError(
          "AWS could not confirm the previous private state. Public resources may still be active and billable. Retry the same route to reconcile them.",
          502,
        );
      }
      throw error;
    }
  } finally {
    stacks.destroy();
    ec2.destroy();
    edge.destroy();
    s3.destroy();
  }
}
