import { afterEach, expect, it, vi } from "vitest";
import { STSClient } from "@aws-sdk/client-sts";
import { EC2Client } from "@aws-sdk/client-ec2";
import { CloudFormationClient } from "@aws-sdk/client-cloudformation";
import { CloudFrontClient } from "@aws-sdk/client-cloudfront";
import * as stacks from "../aws-release/stacks";
import { awsReleaseName } from "../aws-release/remove";
import { serviceKey } from "./infra";
import type { Template } from "./infra-shared";
import { deployCompose } from "./index";

afterEach(() => vi.restoreAllMocks());

it.each(["success", "failed rollout", "foreign distribution", "failed DNS cleanup"])(
  "withdraws the last public route in dependency order (%s)",
  async (scenario) => {
    const options = {
      administratorAccess: true,
      region: "us-east-1",
      roleArn: "arn:aws:iam::123456789012:role/test",
      externalId: "workspace",
    };
    const projectId = "project";
    const name = awsReleaseName(options, projectId);
    const events: string[] = [];
    const domain = "original.cloudfront.net";
    const previous = {
      ZoneA: "us-east-1a",
      ZoneB: "us-east-1b",
      AlbArn: "alb",
      LogGroup: "logs",
      TaskSecurityGroup: "sg",
      SubnetA: "a",
      SubnetB: "b",
      NamespaceId: "ns",
      ClusterArn: "cluster",
    };
    vi.spyOn(STSClient.prototype, "send").mockImplementation(async () => ({
      Credentials: { AccessKeyId: "test", SecretAccessKey: "test", SessionToken: "test" },
    }));
    vi.spyOn(EC2Client.prototype, "send").mockImplementation(async () => ({
      PrefixLists: [{ PrefixListId: "pl-1", OwnerId: "AWS" }],
    }));
    vi.spyOn(CloudFormationClient.prototype, "send").mockImplementation(async (command) => {
      const { StackName } = command.input as { StackName: string };
      const site = StackName === name + "-site";
      if (command.constructor.name === "DeleteStackCommand") {
        expect(site).toBe(true);
        events.push("delete site");
        return {};
      }
      const data = site
        ? { Domain: domain, DistributionId: "distribution" }
        : StackName === name + "-data"
          ? previous
          : {};
      return {
        Stacks: [
          {
            StackId: StackName,
            StackStatus:
              site && events.includes("delete site") ? "DELETE_COMPLETE" : "UPDATE_COMPLETE",
            Tags: [
              {
                Key: "openship:project",
                Value: site && scenario === "foreign distribution" ? "other" : projectId,
              },
            ],
            Outputs: Object.entries(data).map(([OutputKey, OutputValue]) => ({
              OutputKey,
              OutputValue,
            })),
          },
        ],
      };
    });
    vi.spyOn(CloudFrontClient.prototype, "send").mockImplementation(async () => ({
      Distribution: {
        DomainName: domain,
        DistributionConfig: { Aliases: { Items: ["app.example.com"] } },
      },
      ETag: "revision",
    }));
    vi.spyOn(stacks, "ensureStack").mockImplementation(async (_, stack, owner, input) => {
      expect(owner).toBe(projectId);
      const template = input as Template;
      if (stack === name + "-services") {
        expect(template.Resources[serviceKey("web")].Properties.LoadBalancers).toEqual([]);
        events.push("detach");
        if (scenario === "failed rollout") throw new Error("rollout failed");
      } else {
        expect(stack).toBe(name + "-data");
        events.push(template.Outputs.AlbArn ? "keep origin" : "remove origin");
      }
      return previous;
    });
    const result = deployCompose(options, {
      projectId,
      deploymentId: "revision",
      progress: vi.fn(),
      signal: new AbortController().signal,
      publish: (publish) => publish(),
      checkout: vi.fn(),
      saveBuildId: vi.fn(),
      instructions: { kind: "compose", root: ".", install: "", build: "", output: "" },
      runtimeEnv: {},
      buildEnv: {},
      compose: {
        services: [
          {
            name: "web",
            target: "fargate",
            image: "nginx:alpine",
            ports: [80],
            volumes: [],
            cpu: 256,
            memory: 512,
            replicas: 1,
            storageGiB: 20,
            secretKeys: [],
            dependsOn: [],
            rebuild: true,
          },
        ],
      },
      releaseComposeDns: async (target, hosts) => {
        expect(target).toBe(domain);
        expect(hosts).toEqual(["app.example.com"]);
        events.push("release DNS");
        if (scenario === "failed DNS cleanup") throw new Error("DNS failed");
      },
    });
    if (scenario === "success") {
      await expect(result).resolves.toMatchObject({ private: true, url: "" });
      expect(events).toEqual([
        "keep origin",
        "detach",
        "release DNS",
        "delete site",
        "remove origin",
      ]);
    } else {
      await expect(result).rejects.toThrow(/rollout failed|ownership|DNS failed/);
      expect(events).toEqual(
        scenario === "failed DNS cleanup"
          ? ["keep origin", "detach", "release DNS"]
          : ["keep origin", "detach"],
      );
    }
  },
);
