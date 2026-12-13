import { ACMClient, ListCertificatesCommand } from "@aws-sdk/client-acm";
import {
  APIGatewayClient,
  GetRestApisCommand,
  GetResourcesCommand,
} from "@aws-sdk/client-api-gateway";
import {
  ApiGatewayV2Client,
  GetApisCommand,
  GetIntegrationsCommand,
} from "@aws-sdk/client-apigatewayv2";
import {
  ElasticLoadBalancingV2Client,
  DescribeLoadBalancersCommand,
  DescribeListenersCommand,
  DescribeTargetGroupsCommand,
} from "@aws-sdk/client-elastic-load-balancing-v2";
import {
  Route53Client,
  ListHostedZonesCommand,
  ListResourceRecordSetsCommand,
} from "@aws-sdk/client-route-53";
import { awsLoadBalancerHourlyUsd, mapConcurrent, type AwsImportKind } from "@repo/core";
import type { Config, Request } from "../import-data";
import { pages, usingClient } from "../import-utils";
import type { Collect } from "./inventory";
import { dns, ref, certificate, functionRef, type DiscoveryIndex } from "./indexing";

export async function networkInventory(
  kind: AwsImportKind,
  config: Config,
  request: Request,
  add: Collect,
  index?: DiscoveryIndex,
) {
  async function enrich<T>(
    items: T[],
    source: string,
    run: (item: T, idx: DiscoveryIndex) => Promise<void>,
  ) {
    if (!index) return;
    if (items.length > 80) index.limited(source);
    await mapConcurrent(items.slice(0, 80), 2, (item) =>
      index.attempt(source, () => run(item, index)),
    );
  }
  switch (kind) {
    case "alb":
      return usingClient(new ElasticLoadBalancingV2Client(config), async (c) => {
        const lbs = await pages(async (Marker) => {
          const d = await c.send(new DescribeLoadBalancersCommand({ Marker }), request);
          return [d.LoadBalancers, d.NextMarker];
        });
        for (const lb of lbs)
          add(
            lb.LoadBalancerArn,
            lb.LoadBalancerName,
            lb.State?.Code,
            [lb.Type, lb.Scheme].join(" · "),
            {
              aliases: [dns(lb.DNSName)],
              monthlyUsd: lb.Type === "application" ? 730 * awsLoadBalancerHourlyUsd : undefined,
            },
          );
        if (!index || !lbs.length) return;
        await index.attempt("Load balancer targets", async () => {
          const groups = await pages(async (Marker) => {
            const d = await c.send(new DescribeTargetGroupsCommand({ Marker }), request);
            return [d.TargetGroups, d.NextMarker];
          });
          for (const group of groups)
            for (const arn of group.LoadBalancerArns ?? [])
              if (group.TargetGroupArn) index.redirect(group.TargetGroupArn, arn);
        });
        await enrich(lbs, "Load balancer certificates", async (lb, i) => {
          const listeners = await pages(async (Marker) => {
            const d = await c.send(
              new DescribeListenersCommand({ LoadBalancerArn: lb.LoadBalancerArn, Marker }),
              request,
            );
            return [d.Listeners, d.NextMarker];
          });
          for (const l of listeners)
            for (const cert of l.Certificates ?? [])
              if (lb.LoadBalancerArn)
                i.addTarget(lb.LoadBalancerArn, certificate(cert.CertificateArn));
        });
      });
    case "acm":
      return usingClient(new ACMClient(config), async (c) => {
        const certificates = await pages(async (NextToken) => {
          const d = await c.send(
            new ListCertificatesCommand({
              NextToken,
              Includes: {
                keyTypes: [
                  "RSA_1024",
                  "RSA_2048",
                  "RSA_3072",
                  "RSA_4096",
                  "EC_prime256v1",
                  "EC_secp384r1",
                  "EC_secp521r1",
                ],
              },
            }),
            request,
          );
          return [d.CertificateSummaryList, d.NextToken];
        });
        for (const cert of certificates)
          add(cert.CertificateArn, cert.DomainName, cert.Status, cert.Type);
      });
    case "route53":
      return usingClient(new Route53Client(config), async (c) => {
        const zones = await pages(async (Marker) => {
          const d = await c.send(new ListHostedZonesCommand({ Marker }), request);
          return [d.HostedZones, d.NextMarker];
        });
        for (const z of zones)
          add(
            z.Id?.split("/").pop(),
            z.Name?.replace(/\.$/, ""),
            undefined,
            z.Config?.PrivateZone ? "Private hosted zone" : "Public hosted zone",
          );
        await enrich(zones, "Route 53 destinations", async (z, i) => {
          const source = z.Id?.split("/").pop();
          if (!source) return;
          // Read only routing targets. Never project TXT, MX, verification data or raw records.
          const records = await pages(async (cursor) => {
            const [StartRecordName, StartRecordType, StartRecordIdentifier] = cursor
              ? JSON.parse(cursor)
              : [];
            const d = await c.send(
              new ListResourceRecordSetsCommand({
                HostedZoneId: z.Id,
                MaxItems: 300,
                StartRecordName,
                StartRecordType,
                StartRecordIdentifier: StartRecordIdentifier ?? undefined,
              }),
              request,
            );
            return [
              d.ResourceRecordSets,
              d.IsTruncated
                ? JSON.stringify([
                    d.NextRecordName,
                    d.NextRecordType,
                    d.NextRecordIdentifier ?? undefined,
                  ])
                : undefined,
            ];
          });
          for (const row of records) {
            const target =
              row.AliasTarget?.DNSName ??
              (row.Type === "CNAME" ? row.ResourceRecords?.[0]?.Value : undefined);
            if (target) i.addTarget(source, ref(dns(target), "DNS"));
          }
        });
      });
    case "apigateway":
      return usingClient(new APIGatewayClient(config), async (c) => {
        const apis = await pages(async (position) => {
          const d = await c.send(new GetRestApisCommand({ position, limit: 100 }), request);
          return [d.items, d.position];
        });
        for (const api of apis)
          add(api.id, api.name, undefined, "REST API", {
            aliases: [
              "arn:aws:apigateway:" + config.region + "::/restapis/" + api.id,
              dns(api.id + ".execute-api." + config.region + ".amazonaws.com"),
            ],
          });
        await enrich(apis, "REST integrations", async (api, i) => {
          const routes = await pages(async (position) => {
            const d = await c.send(
              new GetResourcesCommand({
                restApiId: api.id,
                embed: ["methods"],
                position,
                limit: 100,
              }),
              request,
            );
            return [d.items, d.position];
          });
          for (const route of routes)
            for (const method of Object.values(route.resourceMethods ?? {})) {
              const arn = functionRef(method.methodIntegration?.uri);
              if (arn && api.id) i.addTarget(api.id, ref(arn, "Integration"));
            }
        });
      });
    case "apigatewayv2":
      return usingClient(new ApiGatewayV2Client(config), async (c) => {
        const apis = await pages(async (NextToken) => {
          const d = await c.send(new GetApisCommand({ NextToken }), request);
          return [d.Items, d.NextToken];
        });
        for (const api of apis)
          add(api.ApiId, api.Name, undefined, api.ProtocolType, {
            aliases: [
              "arn:aws:apigateway:" + config.region + "::/apis/" + api.ApiId,
              dns(api.ApiEndpoint?.split("/")[2]),
            ],
          });
        await enrich(apis, "HTTP integrations", async (api, i) => {
          const integrations = await pages(async (NextToken) => {
            const d = await c.send(
              new GetIntegrationsCommand({ ApiId: api.ApiId, NextToken }),
              request,
            );
            return [d.Items, d.NextToken];
          });
          for (const integration of integrations) {
            const arn = functionRef(integration.IntegrationUri);
            if (arn && api.ApiId) i.addTarget(api.ApiId, ref(arn, "Integration"));
          }
        });
      });
    default:
      throw new Error("Unsupported AWS inventory");
  }
}
