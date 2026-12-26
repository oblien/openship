import {
  LambdaWebClient,
  paginateListWebFunctionRevisions,
  ListTagsCommand,
  GetWebFunctionCommand,
  CreateWebFunctionCommand,
  CreateWebFunctionRevisionCommand,
  GetWebFunctionRevisionCommand,
  CreateWebFunctionEndpointCommand,
  GetWebFunctionEndpointCommand,
  UpdateWebFunctionEndpointCommand,
  DeleteWebFunctionEndpointCommand,
  type RevisionConfig,
} from "@aws-sdk/client-lambda-web";
import { poll } from "./stacks";

const missing = (e: unknown) => e instanceof Error && e.name === "ResourceNotFoundException";

export async function ownedWebFunctionTags(client: LambdaWebClient, resource: string | undefined, owner: string, signal: AbortSignal) {
  if (!resource) throw new Error("AWS did not return the function ARN.");
  const { tags } = await client.send(new ListTagsCommand({ resource }), { abortSignal: signal });
  if (tags?.["openship:project"] !== owner) throw new Error("AWS function ownership could not be verified.");
  return tags;
}

export async function publishWebFunction(
  client: LambdaWebClient,
  functionName: string,
  owner: string,
  release: string,
  bucket: string,
  key: string,
  versionId: string,
  executionRoleArn: string,
  env: Record<string, string>,
  signal: AbortSignal,
  prepareDelivery: (originDomain: string) => Promise<string>,
  endpointName = "live",
  switchingOrigin = false,
  progress?: (message: string) => void,
  egressNetworkConnectorArn?: string,
) {
  const opts = { abortSignal: signal };
  let lastState = "";
  let lastReport = 0;
  const report = (subject: string, state: string) => {
    const message = "Lambda " + subject + " · " + state;
    if (message !== lastState || Date.now() - lastReport >= 30_000) {
      progress?.(message);
      lastState = message;
      lastReport = Date.now();
    }
  };
  const input = { functionName };
  const endpointConfig = {
    endpointName,
    endpointType: "HomeRegion",
    autoDeploymentMode: "Disabled",
    authType: "ApplicationManaged",
  } as const;
  const endpoint = { ...input, endpointName: endpointConfig.endpointName };
  const revisionConfig: RevisionConfig = {
    description: release,
    buildConfig: {
      codeConfig: { s3Object: { bucket, key, versionId } },
      runtimeConfig: { runtime: "nodejs24.x" },
    },
    serviceConfig: {
      executionRoleArn,
      ...(egressNetworkConnectorArn && { egressNetworkConnectorArn }),
      environmentVariables: { ...env, AWS_LAMBDA_NODEJS_ENTRYPOINT: "openship-bootstrap.mjs" },
    },
  };
  const existing = await client.send(new GetWebFunctionCommand(input), opts).catch((error) => {
    if (!missing(error)) throw error;
    return undefined;
  });
  if (existing) await ownedWebFunctionTags(client, existing.functionArn, owner, signal);
  let savedRevision: string | undefined;
  if (existing) {
    for await (const page of paginateListWebFunctionRevisions(
      { client, stopOnSameToken: true },
      input,
      opts,
    )) {
      savedRevision = page.revisions?.find((rev) => rev.description === release)?.revisionId;
      if (savedRevision) break;
    }
  }
  const revisionId =
    savedRevision ??
    (existing
      ? (
          await client.send(
            new CreateWebFunctionRevisionCommand({ ...input, ...revisionConfig }),
            opts,
          )
        ).revisionId
      : (
          await client.send(
            new CreateWebFunctionCommand({
              ...input,
              revisionConfig,
              endpointConfig,
              tags: { "openship:project": owner },
            }),
            opts,
          )
        ).revision?.revisionId);
  if (!revisionId) throw new Error("Lambda did not return a revision ID.");
  await poll(async () => {
    const revision = await client.send(
      new GetWebFunctionRevisionCommand({ ...input, revisionId }),
      opts,
    );
    if (revision.state) report("revision " + revisionId, revision.state);
    if (revision.state === "Failed")
      throw new Error("Lambda revision failed. " + revision.stateReason);
    if (revision.state === "Active") {
      // A recovered deployment may have created its immutable revision before
      // the operator changed or revoked the connector grant.
      if (revision.serviceConfig?.egressNetworkConnectorArn !== egressNetworkConnectorArn)
        throw new Error("The saved Lambda revision has different network access. Start a new deployment.");
      return true;
    }
  }, signal);
  const weights = [{ revisionId, weight: 100 }];
  const readEndpoint = () =>
    poll(async () => {
      const info = await client.send(new GetWebFunctionEndpointCommand(endpoint), opts);
      if (info.state) report("endpoint " + endpointName, [info.state, info.updateStatus].filter(Boolean).join(" · "));
      if (info.updateStatus === "Failed" || info.state === "Failed")
        throw new Error("Lambda endpoint failed. " + (info.updateStatusReason || info.stateReason));
      if (info.state === "Active" && info.updateStatus !== "InProgress" && info.domainName)
        return info;
    }, signal);
  const endpointInfo = await readEndpoint().catch(async (error) => {
    // First publication creates the endpoint with the function. An existing
    // function can need a replacement if its endpoint was removed in AWS.
    if (!existing || !missing(error)) throw error;
    await client.send(
      new CreateWebFunctionEndpointCommand({
        ...input,
        ...endpointConfig,
        revisionWeights: weights,
      }),
      opts,
    );
    return readEndpoint();
  });
  // During a mode change only the inactive origin is updated before the cutover.
  let url = switchingOrigin ? undefined : await prepareDelivery(endpointInfo.domainName!);
  const servesRevision = (info: typeof endpointInfo) =>
    info.revisionWeights?.some((w) => w.revisionId === revisionId && w.weight === 100);
  if (!servesRevision(endpointInfo)) {
    await client.send(
      new UpdateWebFunctionEndpointCommand({ ...endpoint, revisionWeights: weights }),
      opts,
    );
    await poll(async () => servesRevision(await readEndpoint()) || undefined, signal);
  }
  url ??= await prepareDelivery(endpointInfo.domainName!);
  return { url, resource: endpointInfo.functionArn!, revision: revisionId };
}

/** Called only after the project distribution has moved away from this managed endpoint. */
export async function retireReleaseEndpoint(
  client: LambdaWebClient,
  functionName: string,
  endpointName: "live" | "pages",
  signal: AbortSignal,
) {
  try {
    await client.send(new DeleteWebFunctionEndpointCommand({ functionName, endpointName }), {
      abortSignal: signal,
    });
  } catch (error) {
    if (!missing(error)) throw error;
  }
}
