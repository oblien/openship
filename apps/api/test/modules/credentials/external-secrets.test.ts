import { repos, seedOwner } from "../jobs/_harness";
import { Hono } from "hono";
import { afterEach, expect, it, vi } from "vitest";
import { BuildLogger } from "@repo/adapters";
import { ENV_MASK } from "@repo/core";
import { encrypt } from "@repo/platform/engine/lib/encryption";
import { writeCredentialSecrets } from "@repo/platform/engine/modules/credentials/credential.service";
import {
  activeServiceSecrets,
  deploymentExternalSecrets,
} from "@repo/platform/engine/modules/external-secrets/runtime";
import * as provider from "@repo/platform/engine/modules/external-secrets/provider";
import { loadServiceDeployEnvironment } from "@repo/platform/engine/modules/deployments/compose/required-env-preflight";
import { projectRoutes } from "../../../src/modules/projects/project.routes";
import { handleApiError } from "../../../src/middleware/error-handler";
import {
  seedProject,
  seedDeployment,
  seedService,
  seedServiceDeployment,
  setActive,
} from "../../helpers/seed";

const app = new Hono().onError(handleApiError).route("/api/projects", projectRoutes);
afterEach(() => vi.restoreAllMocks());
async function request(
  method: string,
  path: string,
  { auth, body }: { auth: Record<string, string>; body?: unknown },
) {
  const res = await app.request(path, {
    method,
    headers: { ...auth, "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  return { status: res.status, body: await res.json() };
}

it("authorizes links, masks reads, isolates services, and replays the version used by a release", async () => {
  const owner = await seedOwner();
  const outsider = await seedOwner();
  const project = await seedProject(owner.orgId);
  const sibling = await seedProject(owner.orgId);
  const service = await seedService(project.id, {
    name: "api",
    environment: { COMPOSE_URL: "db://${DB}" },
    advanced: { environmentTemplateKeys: ["COMPOSE_URL"] },
  });
  const worker = await seedService(project.id, { name: "worker" });
  const auth = owner.auth;
  const url = "/api/projects/" + project.id + "/env/external-secrets";
  const credential = await repos.credential.create({
    organizationId: owner.orgId,
    name: "Production vault",
    provider: "openbao",
    selector: "https://vault.example",
    publicFields: { grants: project.id + "/production", mount: "secret", roleId: "role" },
    secretsEnc: writeCredentialSecrets({ secretId: "fixture-auth" }),
  });
  const reference = { connectionId: credential.id, path: "db", field: "password" };
  const input = { environment: "production", key: "DB", previousId: null, reference };
  let version = 1;
  const values = ["", "fixture-${OTHER}-{{publicUrl:db}}-$&", "fixture-rotated"];
  const read = vi.fn(async (_ref, pin?: number) => {
    const requested = pin ?? version;
    return { value: values[requested], version: requested, identity: "identity-" + requested };
  });
  vi.spyOn(provider, "openSecretStore").mockResolvedValue(read);

  const options = await request("GET", url + "?environment=production", { auth });
  expect(options.status, JSON.stringify(options.body)).toBe(200);
  expect(options.body.data.stores).toEqual([
    { id: credential.id, name: "Production vault", provider: "openbao" },
  ]);
  expect((await request("GET", url + "?environment=preview", { auth })).body.data.stores).toEqual(
    [],
  );
  expect((await request("PUT", url, { auth: outsider.auth, body: input })).status).toBe(404);
  expect(
    (await request("PUT", url.replace(project.id, sibling.id), { auth, body: input })).status,
  ).toBe(403);
  expect(
    (await request("PUT", url, { auth, body: { ...input, environment: "preview" } })).status,
  ).toBe(403);
  expect((await request("PUT", url, { auth, body: input })).status).toBe(200);
  expect((await request("PUT", url, { auth, body: input })).status).toBe(409);
  const listed = await request(
    "GET",
    url.replace("/external-secrets", "") + "?environment=production",
    { auth },
  );
  expect(listed.body.data).toEqual([
    expect.objectContaining({ key: "DB", externalSecret: reference, value: ENV_MASK }),
  ]);
  expect(await repos.project.getEnvMap(project.id, "production", null)).toEqual({});
  expect(read).not.toHaveBeenCalled();

  await repos.project.mergeEnvVars(
    project.id,
    "production",
    [{ key: "DB", value: encrypt("worker-only") }],
    [],
    worker.id,
  );
  const first = await seedDeployment(project);
  const secrets = await deploymentExternalSecrets(first, true);
  const logger = new BuildLogger();
  logger.protectSecrets(secrets.values());
  expect(logger.redact(values[1])).not.toContain(values[1]);
  const layered = await loadServiceDeployEnvironment({
    projectId: project.id,
    dep: first,
    service,
    projectEnv: {},
    frozenEnv: {},
    logger,
    runtimeSecrets: secrets,
  });
  expect(secrets.materialize(layered.env)).toMatchObject({
    DB: values[1],
    COMPOSE_URL: "db://" + values[1],
  });
  expect(secrets.layer(worker.id, null)).toBeUndefined();
  const stored = await repos.deployment.findById(first.id);
  expect(stored?.externalSecretPins).toEqual([
    {
      ...reference,
      key: "DB",
      serviceId: null,
      consumerId: service.id,
      version: 1,
      identity: "identity-1",
    },
  ]);
  expect(JSON.stringify(stored)).not.toContain(values[1]);
  await setActive(project.id, first.id);
  expect((await activeServiceSecrets(first, service))?.pins).toEqual(secrets.pins);
  expect(await activeServiceSecrets(first, worker)).toBeUndefined();

  version = 2;
  const partial = await seedDeployment(project);
  const calls = read.mock.calls.length;
  const subset = await deploymentExternalSecrets(partial, true, [worker.id]);
  expect(subset.pins).toEqual([]);
  expect(partial.externalSecretPins).toEqual(first.externalSecretPins);
  expect(read).toHaveBeenCalledTimes(calls);
  const roleChange = await seedDeployment(project, {
    meta: { roleConfiguration: { sourceDeploymentId: first.id } },
  });
  const retained = await deploymentExternalSecrets(roleChange, true, undefined, service.id);
  expect(retained.pins).toEqual(first.externalSecretPins);

  const second = await deploymentExternalSecrets(await seedDeployment(project), true);
  expect(second.pins[0].version).toBe(2);
  await repos.project.mergeEnvVars(
    project.id,
    "production",
    [{ key: "DB", value: encrypt("new-override") }],
    [],
    service.id,
  );
  await expect(activeServiceSecrets(first, service)).rejects.toMatchObject({
    code: "SERVICE_ENVIRONMENT_CHANGED",
  });
  const rollback = await seedDeployment(project, {
    trigger: "rollback",
    meta: { rollbackSecretSourceId: first.id },
  });
  const replay = await deploymentExternalSecrets(rollback, true);
  const restored = await loadServiceDeployEnvironment({
    projectId: project.id,
    dep: rollback,
    service,
    projectEnv: {},
    frozenEnv: {},
    logger,
    runtimeSecrets: replay,
  });
  expect(replay.materialize(restored.env).DB).toBe(values[1]);

  const infraRelease = await seedDeployment(project, { externalSecretPins: second.pins });
  const infraRow = await seedServiceDeployment(infraRelease.id, service, {
    containerId: "rotated-infrastructure",
  });
  await repos.service.carryServiceDeployments([infraRow], partial.id);
  expect((await repos.deployment.findById(partial.id))?.externalSecretPins).toEqual(second.pins);
  const foreignRelease = await seedDeployment(sibling);
  await expect(
    repos.service.carryServiceDeployments([infraRow], foreignRelease.id),
  ).rejects.toThrow("same project");
  expect(await repos.service.listByDeployment(foreignRelease.id)).toEqual([]);

  const readCount = read.mock.calls.length;
  await repos.credential.update(owner.orgId, credential.id, {
    publicFields: { ...credential.publicFields, grants: "" },
  });
  await expect(deploymentExternalSecrets(rollback, true)).rejects.toMatchObject({
    code: "EXTERNAL_SECRET_UNAVAILABLE",
  });
  expect(read).toHaveBeenCalledTimes(readCount);
});
