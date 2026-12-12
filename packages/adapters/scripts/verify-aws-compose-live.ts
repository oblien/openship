/** Explicitly opt-in integration check against a dedicated, billable AWS account.
 * Uses fresh random project IDs only. Never accept arbitrary cleanup targets. */
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { CloudFormationClient } from "@aws-sdk/client-cloudformation";
import type { AwsComposeService } from "@repo/core";
import { awsAccountAccess } from "../src/compute/aws-account";
import { awsManagedReleases } from "../src/compute/aws-release";
import { awsReleaseName, removeAwsRelease } from "../src/compute/aws-release/remove";
import { readOwnedStack } from "../src/compute/aws-release/stacks";
import { awsComposeDelivery } from "../src/compute/aws-compose/delivery";
import { awsComposeObservability } from "../src/compute/aws-compose/observability";
import { cancelComposeBuild } from "../src/compute/aws-compose/build";

const {
  AWS_REGION: region,
  OPENSHIP_TEST_ROLE_ARN: roleArn,
  OPENSHIP_TEST_EXTERNAL_ID: externalId,
} = process.env;
const scenario = process.argv[2];
if (
  !region ||
  !roleArn ||
  !externalId ||
  !["public", "data"].includes(scenario ?? "") ||
  process.argv[3] !== "--create-billable-resources"
)
  throw new Error(
    "Set a sandbox region, role and external ID, and opt in explicitly. See docs/aws-compose.md.",
  );

const options = {
  region,
  roleArn,
  externalId,
  administratorAccess: true,
  ignoreConfiguredEndpointUrls: true,
};
const account = awsAccountAccess(options);
await account.verify();
const projectId = "qa-ecs-" + randomUUID();
const name = awsReleaseName(options, projectId);
console.log("Disposable AWS project", projectId, name);
const run = awsManagedReleases(options);
const delivery = awsComposeDelivery(options);
const signal = AbortSignal.timeout(60 * 60_000);
const busybox = "public.ecr.aws/docker/library/busybox:latest";
const commit = "2fee7d3e736cd8a6576bdbc8ac8b85508b5f5959";
const service = (name: string, fields: Partial<AwsComposeService>): AwsComposeService => ({
  name,
  target: "fargate",
  image: busybox,
  cpu: 256,
  memory: 512,
  replicas: 1,
  storageGiB: 20,
  ports: [],
  volumes: [],
  dependsOn: [],
  secretKeys: [],
  rebuild: true,
  ...fields,
});

async function deploy(
  services: AwsComposeService[],
  composeEnv: Record<string, Record<string, string>> = {},
) {
  const deploymentId = randomUUID();
  let buildId: string | undefined;
  const receipt = await run({
    projectId,
    deploymentId,
    compose: { services },
    composeEnv,
    signal,
    instructions: {
      kind: "compose",
      buildSize: "small",
      root: ".",
      output: ".",
      install: "",
      build: "",
    },
    buildEnv: {},
    runtimeEnv: {},
    progress: console.log,
    checkout: async () => ({
      method: "archive",
      url: "https://codeload.github.com/docker/awesome-compose/zip/" + commit,
    }),
    saveBuildId: async (id) => {
      buildId = id;
    },
    publish: async (publish) => publish(),
  }).catch(async (error) => {
    if (buildId) await cancelComposeBuild(options, projectId, deploymentId, buildId);
    throw error;
  });
  return { ...receipt, project: projectId, kind: "compose" as const };
}

try {
  if (scenario === "public") {
    let url: string | undefined;
    for (const revision of ["first", "second"]) {
      const live = await deploy([
        service("web", {
          image: "public.ecr.aws/docker/library/nginx:alpine",
          ports: [80],
          port: 80,
          path: "/",
          command: [
            "sh",
            "-ec",
            "echo " +
              revision +
              " > /usr/share/nginx/html/index.html && exec nginx -g 'daemon off;'",
          ],
        }),
        service("timer", {
          target: "schedule",
          schedule: "rate(1 day)",
          command: ["echo", "scheduled"],
        }),
        service("migrate", { target: "job", command: ["echo", "ready"] }),
      ]);
      url ??= live.url;
      assert.equal(live.url, url);
      assert.match(url, /^https:\/\/[a-z0-9]+\.cloudfront\.net$/);
      const topology = (await delivery.inspect(live)).topology;
      for (const kind of ["cloudfront", "alb", "ecs", "eventbridge"])
        assert(
          topology.nodes.some((node) => node.service === kind),
          kind,
        );
      let body = "";
      for (let attempt = 0; attempt < 24; attempt++) {
        const response = await fetch(url, {
          signal: AbortSignal.any([signal, AbortSignal.timeout(10_000)]),
        });
        body = response.ok ? (await response.text()).trim() : "";
        if (body === revision) break;
        await delay(5_000, undefined, { signal });
      }
      assert.equal(body, revision);
    }
  } else {
    const mount = { efs: true, volumes: [{ name: "files", path: "/files", readOnly: false }] };
    const live = await deploy(
      [
        service("db", { target: "postgres", database: "openship", username: "openship" }),
        service("cache", { target: "valkey" }),
        service("build", {
          target: "job",
          build: "nginx-nodejs-redis/nginx",
          command: ["nginx", "-v"],
        }),
        service("migrate", {
          target: "job",
          image: "public.ecr.aws/docker/library/postgres:16-alpine",
          dependsOn: ["db"],
          command: ["psql", "-v", "ON_ERROR_STOP=1", "-c", "CREATE TABLE smoke(i INT); SELECT 1;"],
          secretKeys: ["PGHOST", "PGUSER", "PGDATABASE"],
        }),
        service("ping", {
          target: "job",
          image: "public.ecr.aws/docker/library/redis:7-alpine",
          dependsOn: ["cache"],
          command: ["sh", "-ec", 'redis-cli --tls -u "$REDIS_URL" ping | grep PONG'],
          secretKeys: ["REDIS_URL"],
        }),
        service("write", {
          target: "job",
          ...mount,
          command: ["sh", "-ec", "echo test > /files/test"],
        }),
        service("worker", {
          ...mount,
          dependsOn: ["write"],
          command: ["sh", "-ec", "grep -qx test /files/test && echo verified && sleep 7200"],
        }),
      ],
      {
        migrate: { PGHOST: "db", PGUSER: "openship", PGDATABASE: "openship" },
        ping: { REDIS_URL: "redis://cache:6379" },
      },
    );
    assert(live.private && !live.url);
    assert.match(live.images?.build ?? "", /@sha256:[a-f0-9]{64}$/);
    const monitor = awsComposeObservability(options);
    const lines = await monitor.logs(projectId, { tail: 100, release: live });
    assert(
      lines.some(
        (line) => line.entry.serviceName === "worker" && line.entry.message.includes("verified"),
      ),
    );
    await delivery.setEnabled(live, false);
    await delivery.setEnabled(live, true);
  }
} finally {
  await removeAwsRelease(
    options,
    projectId,
    "compose",
    undefined,
    async (m) => console.log(m),
    true,
  );
  const cf = new CloudFormationClient(account.config);
  try {
    for (const suffix of [
      "site",
      "services",
      "jobs",
      "bindings",
      "data",
      "image-builder",
      "images",
    ])
      assert.equal(await readOwnedStack(cf, name + "-" + suffix, projectId), undefined, suffix);
  } finally {
    cf.destroy();
  }
}
console.log("AWS Compose verification and removal passed.");
