import {
  CloudFrontClient,
  GetDistributionCommand,
  ListDistributionsCommand,
} from "@aws-sdk/client-cloudfront";
import { ECSClient, ListClustersCommand } from "@aws-sdk/client-ecs";
import {
  LambdaClient,
  ListFunctionsCommand,
  GetFunctionConfigurationCommand,
  GetFunctionUrlConfigCommand,
  ListVersionsByFunctionCommand,
} from "@aws-sdk/client-lambda";
import {
  LambdaWebClient,
  ListWebFunctionsCommand,
  ListWebFunctionRevisionsCommand,
} from "@aws-sdk/client-lambda-web";
import { S3Client, ListBucketsCommand, GetBucketWebsiteCommand } from "@aws-sdk/client-s3";
import { mapConcurrent, type ProviderResource } from "@repo/core";
import {
  hostnames,
  inspection,
  variableNames,
  type ProviderImportDriver,
} from "../provider-import";
import { awsAccountAccess, type AwsAccountOptions } from "./account";
import { awsMachineProvider } from "./machine";

import { pages, usingClient, webEndpoints } from "./import-utils";
import { awsImportOperations } from "./import-operations";
import { inspectCluster } from "./import-ecs";
import { dataInventory } from "./import-data";

export function awsImports(options: AwsAccountOptions): ProviderImportDriver {
  const signal = AbortSignal.timeout(60_000);
  const { config, account } = awsAccountAccess(options, signal);
  const request = { abortSignal: signal };
  const region = options.region;
  const resource = (
    id: string | undefined,
    name: string | undefined,
    status?: string,
    detail?: string,
    revision?: string,
  ): ProviderResource => {
    if (!id || !name) throw new Error("Invalid AWS resource identity");
    return { id, name, status: status ?? "Available", detail, revision };
  };
  return {
    account,
    operations: (link, service) => awsImportOperations(config, request, link, service),
    async list(kind) {
      switch (kind) {
        case "cloudfront":
          return usingClient(new CloudFrontClient(config), (c) =>
            pages<ProviderResource>(async (Marker) => {
              const { DistributionList: d } = await c.send(
                new ListDistributionsCommand({ Marker }),
                request,
              );
              return [
                d?.Items?.map((s) =>
                  resource(
                    s.Id,
                    s.Aliases?.Items?.[0] ?? s.DomainName,
                    s.Enabled ? s.Status : "Disabled",
                    s.DomainName,
                    s.LastModifiedTime?.toISOString(),
                  ),
                ),
                d?.NextMarker,
              ];
            }),
          );
        case "lambda":
          return usingClient(new LambdaClient(config), (c) =>
            pages<ProviderResource>(async (Marker) => {
              const d = await c.send(new ListFunctionsCommand({ Marker }), request);
              return [
                d.Functions?.map((f) =>
                  resource(
                    f.FunctionArn,
                    f.FunctionName,
                    f.State,
                    f.Runtime ?? f.PackageType,
                    f.RevisionId,
                  ),
                ),
                d.NextMarker,
              ];
            }),
          );
        case "lambda-web":
          return usingClient(new LambdaWebClient(config), (c) =>
            pages<ProviderResource>(async (nextToken) => {
              const d = await c.send(new ListWebFunctionsCommand({ nextToken }), request);
              return [
                d.functions?.map((f) =>
                  resource(
                    f.functionArn,
                    f.functionName,
                    f.state,
                    "Lambda Web",
                    f.updatedAt?.toISOString(),
                  ),
                ),
                d.nextToken,
              ];
            }),
          );
        case "ecs":
          return usingClient(new ECSClient(config), (c) =>
            pages<ProviderResource>(async (nextToken) => {
              const d = await c.send(new ListClustersCommand({ nextToken }), request);
              return [
                d.clusterArns?.map((id) =>
                  resource(id, id.split("/").pop(), "Active", "ECS cluster"),
                ),
                d.nextToken,
              ];
            }),
          );
        case "s3":
          return usingClient(new S3Client(config), async (c) => {
            const buckets = await pages<string>(async (ContinuationToken) => {
              const d = await c.send(
                new ListBucketsCommand({
                  BucketRegion: region,
                  MaxBuckets: 100,
                  ContinuationToken,
                }),
                request,
              );
              return [d.Buckets?.flatMap((b) => (b.Name ? [b.Name] : [])), d.ContinuationToken];
            });
            const sites = await mapConcurrent(buckets, 5, async (Bucket) => {
              try {
                const site = await c.send(
                  new GetBucketWebsiteCommand({ Bucket, ExpectedBucketOwner: account }),
                  request,
                );
                return [
                  resource(Bucket, Bucket, "Configured", site.IndexDocument?.Suffix ?? "Redirect"),
                ];
              } catch (error) {
                if (error instanceof Error && error.name === "NoSuchWebsiteConfiguration")
                  return [];
                throw error;
              }
            });
            return sites.flat();
          });
        case "ec2": {
          const machines = awsMachineProvider(options);
          return pages<ProviderResource>(async (cursor) => {
            const d = await machines.inventory({ cursor });
            return [
              d.machines.map((m) => resource(m.id, m.name, "Discovered", m.size)),
              d.nextCursor,
            ];
          });
        }
        case "rds":
        case "elasticache":
        case "efs":
          return (await dataInventory(kind, config, request)).map(({ resource }) => resource);
        default:
          throw new Error("Unsupported AWS resource");
      }
    },
    async inspect(kind, item, selection) {
      const id = encodeURIComponent(item.id);
      const name = encodeURIComponent(item.name);
      const links = {
        cloudfront: `cloudfront/v4/home#/distributions/${id}`,
        ecs: `ecs/v2/clusters/${name}/services?region=${region}`,
        lambda: `lambda/home?region=${region}#/functions/${name}`,
        "lambda-web": `lambda/home?region=${region}#/web-functions/${name}`,
        s3: `s3/buckets/${id}?region=${region}&tab=properties`,
        ec2: `ec2/home?region=${region}#InstanceDetails:instanceId=${id}`,
        rds: `rds/home?region=${region}#database:id=${name}`,
        elasticache: `elasticache/home?region=${region}`,
        efs: `efs/home?region=${region}#/file-systems/${id}`,
      };
      if (kind === "worker" || kind === "pages") throw new Error("Unsupported AWS resource");
      const view = inspection(item, `https://console.aws.amazon.com/${links[kind]}`);
      if (kind === "cloudfront")
        await usingClient(new CloudFrontClient(config), async (c) => {
          const { Distribution: d, ETag } = await c.send(
            new GetDistributionCommand({ Id: item.id }),
            request,
          );
          if (!d?.DistributionConfig) throw new Error("Missing distribution");
          view.domains = hostnames([...(d.DistributionConfig.Aliases?.Items ?? []), d.DomainName]);
          view.revision = ETag;
          view.components = (d.DistributionConfig.Origins?.Items ?? []).map((o) => ({
            name: o.DomainName!,
            detail: o.S3OriginConfig ? "S3 origin" : o.VpcOriginConfig ? "VPC origin" : "Origin",
          }));
        });
      if (kind === "lambda")
        await usingClient(new LambdaClient(config), async (c) => {
          const FunctionName = item.id;
          const fn = await c.send(new GetFunctionConfigurationCommand({ FunctionName }), request);
          view.status = fn.State ?? item.status;
          view.revision = fn.RevisionId;
          view.variables = variableNames(Object.keys(fn.Environment?.Variables ?? {}));
          view.components.push({
            name: item.name,
            detail: [fn.Runtime ?? fn.PackageType, fn.MemorySize + " MB", fn.Timeout + " s"].join(
              " · ",
            ),
          });
          const [url, versions] = await Promise.allSettled([
            c.send(new GetFunctionUrlConfigCommand({ FunctionName }), request),
            c.send(new ListVersionsByFunctionCommand({ FunctionName, MaxItems: 50 }), request),
          ]);
          if (url.status === "fulfilled" && url.value.FunctionUrl)
            view.domains = hostnames([new URL(url.value.FunctionUrl).hostname]);
          else if (url.status === "rejected" && url.reason?.name !== "ResourceNotFoundException")
            view.warnings.push("The function URL could not be read.");
          if (versions.status === "fulfilled")
            view.releases = (versions.value.Versions ?? [])
              .map((v) => ({ id: v.Version!, createdAt: v.LastModified }))
              .reverse();
          else view.warnings.push("Function versions could not be read.");
        });
      if (kind === "lambda-web")
        await usingClient(new LambdaWebClient(config), async (c) => {
          const functionName = item.name;
          const endpoints = await webEndpoints(c, functionName, request);
          view.domains = hostnames(endpoints.map((e) => e.domainName));
          view.components = endpoints.map((e) => ({
            name: e.endpointName!,
            detail: [e.state, e.authType].join(" · "),
          }));
          const revisions = await pages(async (nextToken) => {
            const d = await c.send(
              new ListWebFunctionRevisionsCommand({ functionName, nextToken }),
              request,
            );
            return [d.revisions, d.nextToken];
          });
          view.releases = revisions.map((r) => ({
            id: r.revisionId!,
            createdAt: r.createdAt?.toISOString(),
            detail: r.state,
          }));
        });
      if (kind === "ecs") await inspectCluster(view, config, request, selection);
      return view;
    },
  };
}
