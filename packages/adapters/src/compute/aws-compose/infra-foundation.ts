import { isIPv4 } from "node:net";
import {
  DescribeManagedPrefixListsCommand,
  DescribeAvailabilityZonesCommand,
  type EC2Client,
} from "@aws-sdk/client-ec2";
import type { AwsComposePlan, AwsComposeService } from "@repo/core";
import {
  attr,
  credentialKey,
  endpointKey,
  id,
  output,
  ref,
  rejectDynamicReferences,
  sub,
  volumeKey,
  type Template,
} from "./infra-shared";

const tcp = (port: number) => ({ IpProtocol: "tcp", FromPort: port, ToPort: port });
const privateSubnets = [ref("PrivateA"), ref("PrivateB")];
const snapshot = { DeletionPolicy: "Snapshot", UpdateReplacePolicy: "Snapshot" };

export async function composeAvailabilityZones(
  ec2: EC2Client,
  previous: Record<string, string> | undefined,
  signal: AbortSignal,
): Promise<[string, string]> {
  // Re-selecting zones on an update would force replacement of the subnets.
  if (previous?.ZoneA && previous.ZoneB) return [previous.ZoneA, previous.ZoneB];
  const { AvailabilityZones } = await ec2.send(
    new DescribeAvailabilityZonesCommand({
      Filters: [
        { Name: "zone-type", Values: ["availability-zone"] },
        { Name: "state", Values: ["available"] },
      ],
    }),
    { abortSignal: signal },
  );
  // https://docs.aws.amazon.com/AmazonCloudFront/latest/DeveloperGuide/private-content-vpc-origins.html
  const excluded = new Set(["use1-az3", "usw1-az2", "apne1-az3", "cac1-az3"]);
  const zones = (AvailabilityZones ?? [])
    .flatMap((zone) =>
      zone.ZoneName && zone.ZoneId && !excluded.has(zone.ZoneId) ? [zone.ZoneName] : [],
    )
    .sort();
  if (zones.length < 2) throw new Error("AWS Compose requires two supported availability zones.");
  return [zones[0], zones[1]];
}

function network(name: string, zones?: [string, string]): Template {
  const namespace = `project-${id(name)}.openship.internal`;
  const template: Template = {
    Resources: {
      Vpc: {
        Type: "AWS::EC2::VPC",
        Properties: { CidrBlock: "10.82.0.0/16", EnableDnsSupport: true, EnableDnsHostnames: true },
      },
      Gateway: { Type: "AWS::EC2::InternetGateway", Properties: {} },
      Attachment: {
        Type: "AWS::EC2::VPCGatewayAttachment",
        Properties: { VpcId: ref("Vpc"), InternetGatewayId: ref("Gateway") },
      },
      Routes: { Type: "AWS::EC2::RouteTable", Properties: { VpcId: ref("Vpc") } },
      DefaultRoute: {
        Type: "AWS::EC2::Route",
        DependsOn: "Attachment",
        Properties: {
          RouteTableId: ref("Routes"),
          DestinationCidrBlock: "0.0.0.0/0",
          GatewayId: ref("Gateway"),
        },
      },
      // Give ordinary Compose hostnames ("db", "worker") a project-local DNS search suffix.
      Dhcp: {
        Type: "AWS::EC2::DHCPOptions",
        Properties: { DomainName: namespace, DomainNameServers: ["AmazonProvidedDNS"] },
      },
      DhcpAssociation: {
        Type: "AWS::EC2::VPCDHCPOptionsAssociation",
        Properties: { VpcId: ref("Vpc"), DhcpOptionsId: ref("Dhcp") },
      },
      Discovery: {
        Type: "AWS::ServiceDiscovery::PrivateDnsNamespace",
        Properties: { Name: namespace, Vpc: ref("Vpc") },
      },
      Tasks: {
        Type: "AWS::EC2::SecurityGroup",
        Properties: { VpcId: ref("Vpc"), GroupDescription: "OpenShip Compose tasks" },
      },
      PeerTraffic: {
        Type: "AWS::EC2::SecurityGroupIngress",
        Properties: {
          GroupId: ref("Tasks"),
          SourceSecurityGroupId: ref("Tasks"),
          IpProtocol: "tcp",
          FromPort: 1,
          ToPort: 65535,
        },
      },
      Cluster: { Type: "AWS::ECS::Cluster", Properties: {} },
      Logs: { Type: "AWS::Logs::LogGroup", Properties: { RetentionInDays: 30 } },
    },
    Outputs: {
      VpcId: output(ref("Vpc")),
      SubnetA: output(ref("PublicA")),
      SubnetB: output(ref("PublicB")),
      TaskSecurityGroup: output(ref("Tasks")),
      NamespaceId: output(ref("Discovery")),
      Namespace: output(namespace),
      ClusterArn: output(attr("Cluster", "Arn")),
      LogGroup: output(ref("Logs")),
    },
  };
  // Only the task subnets have an internet route. Public IPs give Fargate
  // outbound image pulls without NAT gateways. No task permits internet ingress.
  for (const [index, zone] of ["A", "B"].entries()) {
    const AvailabilityZone = zones?.[index] ?? { "Fn::Select": [index, { "Fn::GetAZs": "" }] };
    template.Outputs["Zone" + zone] = output(AvailabilityZone);
    for (const [offset, kind] of ["Public", "Private"].entries()) {
      template.Resources[kind + zone] = {
        Type: "AWS::EC2::Subnet",
        Properties: {
          VpcId: ref("Vpc"),
          AvailabilityZone,
          CidrBlock: `10.82.${index + 2 * offset}.0/24`,
        },
      };
    }
    template.Resources["Routes" + zone] = {
      Type: "AWS::EC2::SubnetRouteTableAssociation",
      Properties: { SubnetId: ref("Public" + zone), RouteTableId: ref("Routes") },
    };
  }
  return template;
}

export async function cloudFrontOriginPrefix(ec2: EC2Client, signal: AbortSignal) {
  const lists = await ec2.send(
    new DescribeManagedPrefixListsCommand({
      Filters: [
        {
          Name: "prefix-list-name",
          Values: ["com.amazonaws.global.cloudfront.origin-facing"],
        },
      ],
    }),
    { abortSignal: signal },
  );
  const prefix = lists.PrefixLists?.find((list) => list.OwnerId === "AWS")?.PrefixListId ?? "";
  if (!prefix) throw new Error("The CloudFront origin prefix list is unavailable in this region.");
  return prefix;
}

export function removeOrigin({ Resources, Outputs }: Template) {
  for (const key of ["OriginGroup", "Origin", "Listener"]) delete Resources[key];
  for (const key of ["AlbArn", "AlbDnsName", "AlbSecurityGroup", "ListenerArn"])
    delete Outputs[key];
}

export function addOrigin({ Resources, Outputs }: Template, prefixListId: string) {
  if (!prefixListId) throw new Error("CloudFront's origin-facing prefix list is required.");
  Resources.OriginGroup = {
    Type: "AWS::EC2::SecurityGroup",
    Properties: {
      VpcId: ref("Vpc"),
      GroupDescription: "CloudFront VPC origin",
      SecurityGroupIngress: [{ ...tcp(80), SourcePrefixListId: prefixListId }],
      SecurityGroupEgress: [
        {
          DestinationSecurityGroupId: ref("Tasks"),
          IpProtocol: "tcp",
          FromPort: 1,
          ToPort: 65535,
        },
      ],
    },
  };
  Resources.Origin = {
    Type: "AWS::ElasticLoadBalancingV2::LoadBalancer",
    Properties: {
      Scheme: "internal",
      Type: "application",
      Subnets: privateSubnets,
      SecurityGroups: [ref("OriginGroup")],
      LoadBalancerAttributes: [
        { Key: "routing.http.drop_invalid_header_fields.enabled", Value: "true" },
      ],
    },
  };
  Resources.Listener = {
    Type: "AWS::ElasticLoadBalancingV2::Listener",
    Properties: {
      LoadBalancerArn: ref("Origin"),
      Protocol: "HTTP",
      Port: 80,
      DefaultActions: [{ Type: "fixed-response", FixedResponseConfig: { StatusCode: "404" } }],
    },
  };
  Outputs.AlbArn = output(ref("Origin"));
  Outputs.AlbDnsName = output(attr("Origin", "DNSName"));
  Outputs.AlbSecurityGroup = output(ref("OriginGroup"));
  Outputs.ListenerArn = output(ref("Listener"));
}

function dataGroup(port: number) {
  return {
    Type: "AWS::EC2::SecurityGroup",
    Properties: {
      VpcId: ref("Vpc"),
      GroupDescription: "OpenShip private data service",
      SecurityGroupIngress: [{ ...tcp(port), SourceSecurityGroupId: ref("Tasks") }],
    },
  };
}

function addVolumes({ Resources, Outputs }: Template, volumes: Set<string>) {
  Resources.FilesGroup = dataGroup(2049);
  Resources.Files = {
    Type: "AWS::EFS::FileSystem",
    DeletionPolicy: "RetainExceptOnCreate",
    UpdateReplacePolicy: "Retain",
    Properties: {
      Encrypted: true,
      BackupPolicy: { Status: "ENABLED" },
      // Override EFS's default anonymous-access policy. Only role grants
      // scoped to this filesystem and a named access point authorize mounts.
      FileSystemPolicy: {
        Version: "2012-10-17",
        Statement: [
          { Bool: { "aws:SecureTransport": "false" } },
          { Null: { "elasticfilesystem:AccessPointArn": "true" } },
        ].map((Condition) => ({
          Effect: "Deny",
          Principal: { AWS: "*" },
          Action: "elasticfilesystem:Client*",
          Resource: "*",
          Condition,
        })),
      },
    },
  };
  Outputs.FileSystem = output(ref("Files"));
  for (const zone of ["A", "B"]) {
    Resources["Mount" + zone] = {
      Type: "AWS::EFS::MountTarget",
      Properties: {
        FileSystemId: ref("Files"),
        SubnetId: ref("Private" + zone),
        SecurityGroups: [ref("FilesGroup")],
      },
    };
  }
  for (const name of volumes) {
    const key = volumeKey(name);
    Resources[key] = {
      Type: "AWS::EFS::AccessPoint",
      Properties: {
        FileSystemId: ref("Files"),
        PosixUser: { Uid: "1000", Gid: "1000" },
        RootDirectory: {
          Path: "/" + key,
          CreationInfo: { OwnerUid: "1000", OwnerGid: "1000", Permissions: "0750" },
        },
      },
    };
    Outputs[key] = output(ref(key));
  }
}

function addDatabase({ Resources, Outputs }: Template, service: AwsComposeService) {
  const suffix = id(service.name);
  const key = "Store" + suffix;
  const credential = credentialKey(service.name);
  const cache = service.target === "valkey";
  const username = cache ? "default" : (service.username ?? "openship");
  const database = service.database ?? "openship";
  const aurora = service.databaseMode === "aurora";
  Outputs["DataShape" + suffix] = output(
    id(JSON.stringify(cache ? ["valkey"] : [service.target, aurora, database, username])),
  );
  // A release copies these values to its immutable runtime secret. Automatic
  // password rotation would invalidate that release and its rollback target.
  Resources[credential] = {
    Type: "AWS::SecretsManager::Secret",
    Properties: {
      GenerateSecretString: {
        SecretStringTemplate: JSON.stringify({ username }),
        GenerateStringKey: "password",
        PasswordLength: 40,
        ExcludePunctuation: true,
      },
    },
  };
  Outputs[credential] = output(ref(credential));
  const password = sub("{{resolve:secretsmanager:${" + credential + "}:SecretString:password}}");
  if (cache) {
    Resources.CacheSubnets = {
      Type: "AWS::ElastiCache::SubnetGroup",
      Properties: { Description: "OpenShip private cache", SubnetIds: privateSubnets },
    };
    Resources.CacheGroup = dataGroup(6379);
    Resources[key] = {
      Type: "AWS::ElastiCache::ReplicationGroup",
      ...snapshot,
      Properties: {
        ReplicationGroupDescription: "OpenShip Valkey",
        Engine: "valkey",
        EngineVersion: "8.0",
        ClusterMode: "disabled",
        NumCacheClusters: 1,
        AutomaticFailoverEnabled: false,
        MultiAZEnabled: false,
        CacheNodeType: "cache.t4g.micro",
        CacheSubnetGroupName: ref("CacheSubnets"),
        SecurityGroupIds: [ref("CacheGroup")],
        AutoMinorVersionUpgrade: true,
        SnapshotRetentionLimit: 7,
        AtRestEncryptionEnabled: true,
        TransitEncryptionEnabled: true,
        AuthToken: password,
      },
    };
    return attr(key, "PrimaryEndPoint.Address");
  }
  const postgres = service.target === "postgres";
  const group = postgres ? "PostgresGroup" : "MysqlGroup";
  Resources.DatabaseSubnets = {
    Type: "AWS::RDS::DBSubnetGroup",
    Properties: {
      DBSubnetGroupDescription: "OpenShip private databases",
      SubnetIds: privateSubnets,
    },
  };
  Resources[group] = dataGroup(postgres ? 5432 : 3306);
  const settings = {
    DBSubnetGroupName: ref("DatabaseSubnets"),
    MasterUsername: username,
    MasterUserPassword: password,
    StorageEncrypted: true,
    BackupRetentionPeriod: 7,
    CopyTagsToSnapshot: true,
  };
  if (aurora) {
    const Engine = postgres ? "aurora-postgresql" : "aurora-mysql";
    Resources[key] = {
      Type: "AWS::RDS::DBCluster",
      ...snapshot,
      Properties: {
        ...settings,
        Engine,
        DatabaseName: database,
        VpcSecurityGroupIds: [ref(group)],
        ServerlessV2ScalingConfiguration: { MinCapacity: 0.5, MaxCapacity: 2 },
      },
    };
    Resources["Writer" + suffix] = {
      Type: "AWS::RDS::DBInstance",
      Properties: {
        Engine,
        DBClusterIdentifier: ref(key),
        DBInstanceClass: "db.serverless",
        PubliclyAccessible: false,
      },
    };
    return attr(key, "Endpoint.Address");
  }
  Outputs["DataSize" + suffix] = output(String(service.storageGiB));
  Resources[key] = {
    Type: "AWS::RDS::DBInstance",
    ...snapshot,
    Properties: {
      ...settings,
      Engine: service.target,
      DBName: database,
      DBInstanceClass: "db.t4g.micro",
      PubliclyAccessible: false,
      VPCSecurityGroups: [ref(group)],
      AutoMinorVersionUpgrade: true,
      AllocatedStorage: String(service.storageGiB),
      StorageType: "gp3",
    },
  };
  return attr(key, "Endpoint.Address");
}

export function foundationTemplate(
  name: string,
  plan: AwsComposePlan,
  prefixListId: string,
  zones?: [string, string],
  keepOrigin = false,
) {
  rejectDynamicReferences([name, plan, prefixListId]);
  const template = network(name, zones);
  const { Resources, Outputs } = template;
  if (keepOrigin || plan.services.some((s) => s.target === "fargate" && s.path))
    addOrigin(template, prefixListId);
  const volumes = new Set<string>();
  for (const service of plan.services) {
    if (["fargate", "job", "schedule"].includes(service.target)) {
      for (const volume of service.volumes) volumes.add(volume.name);
      continue;
    }
    const endpoint =
      service.target === "existing" ? service.endpoint : addDatabase(template, service);
    if (!endpoint || (typeof endpoint === "string" && !/^[a-z0-9.-]+$/i.test(endpoint)))
      throw new Error(`Expected a hostname for AWS service ${service.name}.`);
    Outputs[endpointKey(service.name)] = output(endpoint);
    const address = typeof endpoint === "string" && isIPv4(endpoint);
    const alias = "Alias" + id(service.name);
    Resources[alias] = {
      Type: "AWS::ServiceDiscovery::Service",
      Properties: {
        Name: service.name,
        DnsConfig: {
          NamespaceId: ref("Discovery"),
          RoutingPolicy: "WEIGHTED",
          DnsRecords: [{ Type: address ? "A" : "CNAME", TTL: 30 }],
        },
      },
    };
    Resources[alias + "Record"] = {
      Type: "AWS::ServiceDiscovery::Instance",
      Properties: {
        ServiceId: ref(alias),
        InstanceAttributes: { [address ? "AWS_INSTANCE_IPV4" : "AWS_INSTANCE_CNAME"]: endpoint },
      },
    };
  }
  if (volumes.size) addVolumes(template, volumes);
  return template;
}

// Changes to DBName, MasterUsername or Engine can allocate an empty database.
// Refuse them before submitting an update, even with a final snapshot enabled.
export function assertFoundationUpdate(
  previous: Record<string, string>,
  next: Template,
  originDetached = false,
) {
  if (previous.AlbArn && !next.Outputs.AlbArn && !originDetached)
    throw new Error("Remove the live CloudFront origin before removing the last public AWS route.");
  for (const [key, value] of Object.entries(previous)) {
    if (key.startsWith("Volume") && !next.Outputs[key])
      throw new Error("An AWS deployment cannot remove or rename an existing EFS volume.");
    if (key.startsWith("DataShape") && next.Outputs[key]?.Value !== value)
      throw new Error(
        "An AWS deployment cannot remove or replace an existing managed database or cache.",
      );
    if (key.startsWith("DataSize") && Number(next.Outputs[key]?.Value) < Number(value))
      throw new Error("RDS storage cannot be reduced during an AWS deployment.");
  }
}
