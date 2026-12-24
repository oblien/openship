import { expect, it, vi } from "vitest";
import { bindEnvironments, bindingTemplate, resolveDataConnections } from "./bindings";
import type { AwsComposePlan } from "@repo/core";
import { endpointKey, credentialKey, id, taskKey } from "./infra-shared";
import { retainUnselected } from "./scope";
import { runJob } from "./index";

const plan = (): AwsComposePlan => ({
  services: [
    {
      name: "app",
      target: "fargate",
      secretKeys: ["DATABASE_URL"],
      rebuild: true,
      cpu: 256,
      memory: 512,
      replicas: 1,
      ports: [],
      volumes: [],
      storageGiB: 20,
      dependsOn: ["db"],
    },
    {
      name: "db",
      target: "postgres",
      secretKeys: [],
      rebuild: false,
      cpu: 256,
      memory: 512,
      replicas: 1,
      ports: [],
      volumes: [],
      storageGiB: 20,
      dependsOn: [],
    },
  ],
});
it("binds only database references and keeps unrelated values and external credentials intact", () => {
  const bound = resolveDataConnections(
    {
      DATABASE_URL: "postgresql://dev:old@db:5432/app?pool=1",
      REDIS_URL: "redis://cache:6379/3",
      WORDPRESS_DB_HOST: "mysql:3306",
      WORDPRESS_DB_USER: "alice",
      WORDPRESS_DB_PASSWORD: "old",
      PGHOST: "db",
      PGUSER: "old",
      PGPASSWORD: "old",
      OTHER: "db",
      NAME: "mysql",
      LEGACY_URL: "mysql://user:old@legacy/database",
      UNRELATED: "https://db/path",
    },
    new Map([
      [
        "db",
        { host: "rds.example.org", username: "new", password: "generated", target: "postgres" },
      ],
      [
        "cache",
        { host: "valkey.example.org", username: "default", password: "token", target: "valkey" },
      ],
      [
        "mysql",
        { host: "mysql.example.org", username: "bob", password: "generated", target: "mysql" },
      ],
      ["legacy", { host: "legacy.example.org", target: "existing" }],
    ]),
  );
  expect(bound).toMatchObject({
    DATABASE_URL: "postgresql://new:generated@rds.example.org:5432/app?pool=1&sslmode=require",
    REDIS_URL: "rediss://default:token@valkey.example.org:6379/3",
    WORDPRESS_DB_HOST: "mysql.example.org:3306",
    WORDPRESS_DB_USER: "bob",
    WORDPRESS_DB_PASSWORD: "generated",
    PGHOST: "rds.example.org",
    PGUSER: "new",
    PGPASSWORD: "generated",
    PGSSLMODE: "require",
    LEGACY_URL: "mysql://user:old@legacy.example.org/database",
    UNRELATED: "https://db/path",
    OTHER: "db",
    NAME: "mysql",
  });
});
it("keeps values outside templates and pins an immutable runtime secret per release", async () => {
  const p = plan();
  const send = vi
    .fn()
    .mockResolvedValueOnce({
      SecretString: JSON.stringify({ username: "app", password: "generated" }),
    })
    .mockResolvedValue({});
  const template = bindingTemplate(p, {});
  const refs = await bindEnvironments(
    { send } as never,
    p,
    { app: { DATABASE_URL: "postgres://db/app" } },
    { [credentialKey("db")]: "secret:db", [endpointKey("db")]: "db.example.org" },
    { ["Runtime" + id("app")]: "secret:app" },
    "test-deployment",
    new AbortController().signal,
  );
  expect(refs).toEqual({ app: "secret:app" });
  const input = send.mock.calls[1]![0].input;
  expect(input.SecretString).toContain("generated");
  expect(input.ClientRequestToken).toHaveLength(64);
  expect(p.services[0]!.secretVersion).toEqual(input.ClientRequestToken);
  expect(JSON.stringify([template, p])).not.toContain("generated");
});
it("isolates scoped releases and refuses implicit changes to shared traffic rules", () => {
  const p = plan();
  p.services[0]!.selected = false;
  const key = taskKey("app");
  const task = (image: string) => ({ Type: "AWS::ECS::TaskDefinition", Properties: { image } });
  const prior = { Resources: { [key]: task("old") }, Outputs: { Revision: { Value: "old" } } };
  const next = { Resources: { [key]: task("new") }, Outputs: { Revision: { Value: "new" } } };
  const result = retainUnselected(next, prior, p);
  expect(result.Resources[key]).toEqual(task("old"));
  expect(result.Outputs["Revision" + id("app")]?.Value).toBe("old");
  expect(() =>
    retainUnselected(
      { ...next, Resources: { ...next.Resources, Route1: task("other") } },
      prior,
      p,
    ),
  ).toThrow("full Compose");
});
it("blocks rollout when a migration exits unsuccessfully", async () => {
  const send = vi
    .fn()
    .mockResolvedValueOnce({ tasks: [{ taskArn: "task" }] })
    .mockResolvedValueOnce({
      tasks: [{ lastStatus: "STOPPED", containers: [{ name: "app", exitCode: 1 }] }],
    });
  await expect(
    runJob(
      { send } as never,
      { ClusterArn: "cluster", SubnetA: "a", SubnetB: "b", TaskSecurityGroup: "sg" },
      "definition",
      "migrate",
      "deploy",
      new AbortController().signal,
      vi.fn(),
    ),
  ).rejects.toThrow("migrate");
  expect(send.mock.calls[0]![0].input.clientToken).toHaveLength(32);
});

it("stops the acknowledged task if cancellation races RunTask", async () => {
  const stop = new AbortController();
  const send = vi
    .fn()
    .mockImplementationOnce(async (_command, options) => {
      stop.abort();
      expect(options.abortSignal.aborted).toBe(false);
      return { tasks: [{ taskArn: "launched" }] };
    })
    .mockResolvedValueOnce({});
  await expect(
    runJob(
      { send } as never,
      { ClusterArn: "cluster", SubnetA: "a", SubnetB: "b", TaskSecurityGroup: "sg" },
      "definition",
      "migrate",
      "deploy",
      stop.signal,
      vi.fn(),
    ),
  ).rejects.toMatchObject({ name: "AbortError" });
  expect(send.mock.calls[1]![0].constructor.name).toBe("StopTaskCommand");
  expect(send.mock.calls[1]![0].input).toMatchObject({ cluster: "cluster", task: "launched" });
});
