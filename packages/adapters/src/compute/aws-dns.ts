import {
  Route53Client,
  ListHostedZonesByNameCommand,
  ListResourceRecordSetsCommand,
  ChangeResourceRecordSetsCommand,
  type ResourceRecordSet,
  type Change,
  type RRType,
} from "@aws-sdk/client-route-53";
import { AppError } from "@repo/core";
import { awsAccountAccess, type AwsAccountOptions } from "./aws-account";
import {
  cloudRecordTypes,
  dnsName,
  recordHash,
  type CloudDnsClient,
  type CloudRecordType,
} from "./dns-record-sets";

export function awsDnsClient(options: AwsAccountOptions): CloudDnsClient {
  const { config } = awsAccountAccess(options);
  const send = async <T>(fn: (client: Route53Client) => Promise<T>) => {
    const client = new Route53Client({ ...config, region: "us-east-1" });
    try {
      return await fn(client);
    } finally {
      client.destroy();
    }
  };
  const split = (zone: string) => {
    const [id, apex] = zone.split(":");
    if (!/^Z[A-Z0-9]+$/.test(id) || !apex) throw new AppError("Invalid Route 53 zone.", 400);
    return { id, apex };
  };
  const marker = (apex: string, name: string, type: CloudRecordType) =>
    "_openship-" + recordHash(name + ":" + type).slice(0, 25) + "." + apex;
  async function raw(zoneId: string, name: string, type: RRType) {
    const result = await send((c) =>
      c.send(
        new ListResourceRecordSetsCommand({
          HostedZoneId: zoneId,
          StartRecordName: name,
          StartRecordType: type,
          MaxItems: 2,
        }),
      ),
    );
    const records =
      result.ResourceRecordSets?.filter((r) => dnsName(r.Name!) === name && r.Type === type) ?? [];
    if (
      records.length > 1 ||
      records.some(
        (r) =>
          r.AliasTarget ||
          r.SetIdentifier ||
          r.TrafficPolicyInstanceId ||
          r.HealthCheckId ||
          r.MultiValueAnswer,
      )
    )
      throw new AppError("This Route 53 record uses a routing policy. Manage it in Route 53.", 409);
    return records[0];
  }
  return {
    async findZone(candidates) {
      for (const name of candidates) {
        const result = await send((c) =>
          c.send(new ListHostedZonesByNameCommand({ DNSName: name, MaxItems: 100 })),
        );
        const publicZones =
          result.HostedZones?.filter((z) => !z.Config?.PrivateZone && dnsName(z.Name!) === name) ??
          [];
        if (publicZones.length > 1 || (result.NextDNSName && dnsName(result.NextDNSName) === name))
          throw new AppError("Multiple Route 53 hosted zones have the same name.", 409);
        if (publicZones.length)
          return {
            name,
            id: publicZones[0].Id!.replace("/hostedzone/", "") + ":" + name,
            status: "active",
          };
      }
      return null;
    },
    async keys(zone) {
      const { id } = split(zone);
      const keys: { name: string; type: CloudRecordType }[] = [];
      let next: {
        StartRecordName?: string;
        StartRecordType?: RRType;
        StartRecordIdentifier?: string;
      } = {};
      for (let page = 0; page < 50; page++) {
        const result = await send((c) =>
          c.send(new ListResourceRecordSetsCommand({ HostedZoneId: id, ...next })),
        );
        for (const set of result.ResourceRecordSets ?? [])
          if (cloudRecordTypes.includes(set.Type as CloudRecordType))
            keys.push({ name: dnsName(set.Name!), type: set.Type as CloudRecordType });
        if (!result.IsTruncated) return keys;
        next = {
          StartRecordName: result.NextRecordName,
          StartRecordType: result.NextRecordType,
          StartRecordIdentifier: result.NextRecordIdentifier,
        };
      }
      throw new Error("Too many Route 53 records.");
    },
    async get(zone, name, type) {
      const { id, apex } = split(zone);
      const [data, ownership] = await Promise.all([
        raw(id, name, type),
        raw(id, marker(apex, name, type), "TXT"),
      ]);
      const entries = ownership?.ResourceRecords?.map((record) => record.Value ?? "") ?? [];
      if (entries.some((entry) => !/^"openship:[a-f0-9]{64}"$/.test(entry)))
        throw new AppError("The DNS ownership record is already in use.", 409);
      return {
        ttl: data?.TTL ?? 300,
        values: data?.ResourceRecords?.map((r) => r.Value!) ?? [],
        owned: entries.map((entry) => entry.slice(10, -1)),
        version: { data, ownership },
      };
    },
    async replace(zone, name, type, previous, next) {
      const { id, apex } = split(zone);
      const held = previous.version as { data?: ResourceRecordSet; ownership?: ResourceRecordSet };
      const changes: Change[] = [];
      const add = (
        old: ResourceRecordSet | undefined,
        n: string,
        t: RRType,
        ttl: number,
        values: string[],
      ) => {
        if (old) changes.push({ Action: "DELETE", ResourceRecordSet: old });
        if (values.length)
          changes.push({
            Action: "CREATE",
            ResourceRecordSet: {
              Name: n,
              Type: t,
              TTL: ttl,
              ResourceRecords: values.map((Value) => ({ Value })),
            },
          });
      };
      add(held.data, name, type, next.ttl, next.values);
      if (previous.owned.join() !== next.owned.join())
        add(
          held.ownership,
          marker(apex, name, type),
          "TXT",
          300,
          next.owned.map((h) => '"openship:' + h + '"'),
        );
      // Exact DELETE plus CREATE in one provider transaction prevents lost concurrent DNS updates.
      await send((c) =>
        c.send(
          new ChangeResourceRecordSetsCommand({
            HostedZoneId: id,
            ChangeBatch: { Changes: changes },
          }),
        ),
      );
    },
  };
}
