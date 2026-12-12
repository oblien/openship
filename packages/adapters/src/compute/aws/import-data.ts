import { EFSClient, DescribeFileSystemsCommand } from "@aws-sdk/client-efs";
import {
  ElastiCacheClient,
  DescribeReplicationGroupsCommand,
  DescribeServerlessCachesCommand,
} from "@aws-sdk/client-elasticache";
import {
  RDSClient,
  DescribeDBInstancesCommand,
  DescribeDBClustersCommand,
} from "@aws-sdk/client-rds";
import type { ImportDataKind, ProviderResource } from "@repo/core";
import type { awsAccountAccess } from "./account";
import { pages, usingClient } from "./import-utils";

export type Config = ReturnType<typeof awsAccountAccess>["config"];
export type Request = { abortSignal: AbortSignal };
type DataItem = { resource: ProviderResource; endpoints: string[] };

// Endpoints exist only for exact matches inside the adapter. Even when the
// caller has account access, do not return raw connection strings or AWS replies.
export async function dataInventory(
  kind: ImportDataKind,
  config: Config,
  request: Request,
  warnings?: string[],
): Promise<DataItem[]> {
  const item = (
    id?: string,
    name?: string,
    status?: string,
    detail?: string,
    endpoints: (string | undefined)[] = [],
  ): DataItem => {
    if (!id || !name) throw new Error("Missing resource identity");
    return {
      resource: { id, name, status: status ?? "Available", detail },
      endpoints: endpoints.flatMap((host) => (host ? [host.toLowerCase()] : [])),
    };
  };
  // The instance, cluster and serverless APIs have separate permissions.
  // An ECS review can still use any successful subset. Missing explicitly
  // selected resources are rejected by the selection check in inspectCluster.
  const subset = async (name: string, fetch: Promise<DataItem[]>) => {
    try {
      return await fetch;
    } catch (error) {
      if (!warnings) throw error;
      warnings.push("Could not list " + name + ". Check this connection’s read permissions.");
      return [];
    }
  };
  switch (kind) {
    case "efs":
      return usingClient(new EFSClient(config), (c) =>
        pages(async (Marker) => {
          const d = await c.send(new DescribeFileSystemsCommand({ Marker }), request);
          return [
            d.FileSystems?.map((fs) =>
              item(
                fs.FileSystemId,
                fs.Name || fs.FileSystemId,
                fs.LifeCycleState,
                fs.PerformanceMode,
              ),
            ),
            d.NextMarker,
          ];
        }),
      );
    case "rds":
      return usingClient(new RDSClient(config), async (c) => {
        const instances = subset(
          "RDS instances",
          pages<DataItem>(async (Marker) => {
            const d = await c.send(new DescribeDBInstancesCommand({ Marker }), request);
            return [
              d.DBInstances?.map((db) =>
                item(
                  db.DbiResourceId,
                  db.DBInstanceIdentifier,
                  db.DBInstanceStatus,
                  [db.Engine, db.EngineVersion, db.DBInstanceClass].filter(Boolean).join(" · "),
                  [db.Endpoint?.Address],
                ),
              ),
              d.Marker,
            ];
          }),
        );
        if (!warnings) return instances;
        const clusters = subset(
          "RDS clusters",
          pages<DataItem>(async (Marker) => {
            const d = await c.send(new DescribeDBClustersCommand({ Marker }), request);
            return [
              d.DBClusters?.map((db) =>
                item(
                  db.DbClusterResourceId,
                  db.DBClusterIdentifier,
                  db.Status,
                  [db.Engine, db.EngineVersion, "Cluster"].filter(Boolean).join(" · "),
                  [db.Endpoint, db.ReaderEndpoint, ...(db.CustomEndpoints ?? [])],
                ),
              ),
              d.Marker,
            ];
          }),
        );
        return (await Promise.all([instances, clusters])).flat();
      });
    case "elasticache":
      return usingClient(new ElastiCacheClient(config), async (c) => {
        const groups = subset(
          "ElastiCache replication groups",
          pages<DataItem>(async (Marker) => {
            const d = await c.send(new DescribeReplicationGroupsCommand({ Marker }), request);
            return [
              d.ReplicationGroups?.map((g) =>
                item(g.ARN, g.ReplicationGroupId, g.Status, g.CacheNodeType, [
                  g.ConfigurationEndpoint?.Address,
                  ...(g.NodeGroups ?? []).flatMap((n) => [
                    n.PrimaryEndpoint?.Address,
                    n.ReaderEndpoint?.Address,
                    ...(n.NodeGroupMembers ?? []).map((m) => m.ReadEndpoint?.Address),
                  ]),
                ]),
              ),
              d.Marker,
            ];
          }),
        );
        const caches = subset(
          "ElastiCache serverless caches",
          pages<DataItem>(async (NextToken) => {
            const d = await c.send(new DescribeServerlessCachesCommand({ NextToken }), request);
            return [
              d.ServerlessCaches?.map((g) =>
                item(
                  g.ARN,
                  g.ServerlessCacheName,
                  g.Status,
                  [g.Engine, "Serverless"].filter(Boolean).join(" · "),
                  [g.Endpoint?.Address, g.ReaderEndpoint?.Address],
                ),
              ),
              d.NextToken,
            ];
          }),
        );
        return (await Promise.all([groups, caches])).flat();
      });
  }
}
