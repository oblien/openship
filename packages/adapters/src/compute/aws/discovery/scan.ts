import { EC2Client, DescribeRegionsCommand } from "@aws-sdk/client-ec2";
import {
  AWS_REGIONS,
  awsGlobalImports,
  awsImportKinds,
  mapConcurrent,
  awsImportRegions,
  type AwsImportKind,
  type DiscoveryPlan,
} from "@repo/core";
import type { ProviderImportDriver } from "../../provider-import";
import type { Config, Request } from "../import-data";
import { usingClient } from "../import-utils";
import { DiscoveryIndex, reportFailure } from "./indexing";
import { discoverServices, eventSources, vpcOrigins } from "./workloads";
import { tagGroups, stackGroups } from "./grouping";

export async function discoveryPlan(config: Config, request: Request): Promise<DiscoveryPlan> {
  const scopes = new Set(["global"]);
  try {
    const { Regions } = await usingClient(new EC2Client(config), (client) =>
      client.send(new DescribeRegionsCommand({ AllRegions: false }), request),
    );
    const enabled = new Set(Regions?.map((r) => r.RegionName));
    for (const id of [config.region, ...AWS_REGIONS.map((r) => r.id)])
      if (enabled.has(id) && AWS_REGIONS.some((r) => r.id === id)) scopes.add(id);
    if (scopes.size === 1) throw new Error("No supported regions");
    return { scopes: [...scopes], issues: [] };
  } catch (error) {
    if (AWS_REGIONS.some((r) => r.id === config.region)) scopes.add(config.region);
    return { scopes: [...scopes], issues: [reportFailure("AWS regions", error)] };
  }
}

export async function scanScope(
  base: Config,
  request: Request,
  account: string,
  scope: string,
  key: string,
  makeDriver: (config: Config, index: DiscoveryIndex) => ProviderImportDriver,
) {
  const global = scope === "global";
  const region = global ? "us-east-1" : scope;
  if (!AWS_REGIONS.some((r) => r.id === region)) throw new Error("Unknown region");
  // A remote TLS handshake can take several seconds during a multi-region scan.
  // Keep two attempts bounded by the driver's 60-second deadline for this page.
  const config = {
    ...base,
    region,
    maxAttempts: 2,
    requestHandler: { connectionTimeout: 6000, requestTimeout: 12000, throwOnRequestTimeout: true },
  };
  const started = Date.now();
  const index = new DiscoveryIndex(region, key, account);
  const api = makeDriver(config, index);
  const kinds = (Object.keys(awsImportKinds) as AwsImportKind[]).filter((kind) =>
    global ? awsGlobalImports.has(kind) : awsImportRegions(kind).some((r) => r.id === region),
  );
  const collect = (driver: ProviderImportDriver, kind: AwsImportKind) =>
    index.attempt(awsImportKinds[kind], async () => {
      request.abortSignal.throwIfAborted();
      const rows = await driver.list(kind);
      if (kind === "ecs") return discoverServices(index, config, request, rows);
      for (const item of rows)
        index.add(kind, item, {
          aliases:
            kind === "ec2"
              ? ["arn:aws:ec2:" + region + ":" + account + ":instance/" + item.id]
              : kind === "s3"
                ? ["arn:aws:s3:::" + item.id]
                : [],
        });
      if (kind === "lambda" && rows.length)
        await index.attempt("Lambda event sources", () => eventSources(index, config, request));
      if (kind === "cloudfront")
        await index.attempt("CloudFront VPC origins", () => vpcOrigins(index, config, request));
    });
  await mapConcurrent(kinds, 5, (kind) => collect(api, kind));

  // A cold connection can time out during the initial fan-out. Retry up to two
  // failed listings once, after the burst, leaving room for tags and stacks.
  // Keep the original page deadline and never retry authorization or quota errors.
  if (!request.abortSignal.aborted && Date.now() - started < 30_000) {
    const slow = kinds
      .filter((kind) => index.issues.get(awsImportKinds[kind])?.reason === "timeout")
      .slice(0, 2);
    if (slow.length) {
      const retryConfig: typeof config = { ...config, maxAttempts: 1 };
      const retry = makeDriver(retryConfig, index);
      await Promise.all(
        slow.map((kind) => {
          index.issues.delete(awsImportKinds[kind]);
          return collect(retry, kind);
        }),
      );
    }
  }
  if (!global && index.size)
    await Promise.all([
      index.attempt("Resource tags", () => tagGroups(index, config, request)),
      index.attempt("CloudFormation stacks", () => stackGroups(index, config, request)),
    ]);
  return index.result();
}
