import { beforeEach, expect, it, vi } from "vitest";
import { getCredentialProvider } from "@repo/core";
import { repos } from "@repo/db";
import { seedOrg } from "../../helpers/seed";
import {
  createCredential,
  updateCredential,
  verifyCredential,
} from "@repo/platform/engine/modules/credentials/credential.service";
import { verifyCredentialValues } from "@repo/platform/engine/modules/credentials/verify";
import { GITEA_PROVIDER as definition } from "@repo/core";
import {
  allPages,
  instanceCredentials,
  instanceRequest,
  segment,
  withInstanceConnection,
} from "@repo/platform/engine/modules/git/instance-client";

const safeFetch = vi.hoisted(() => vi.fn());
vi.mock("@repo/platform/engine/lib/safe-fetch", () => ({ safeFetch }));

const provider = getCredentialProvider("gitea")!;
const host = "git.example.com";
const token = "workspace-gitea-token";
const origin = "https://" + host;
const giteaCredentials = (org: string) => instanceCredentials(definition, org, origin);
const projectConnection = (org: string, url = origin) => withInstanceConnection(
  definition, org, url, (request) => request("repos/team/widgets"),
);
const giteaRequest = async (creds: { host: string; token: string }, path: string, query?: Record<string,string>) =>
  instanceRequest(definition, { source: "token", origin: "https://" + creds.host, token: creds.token })(path, query);
const project = {
  id: 45,
  owner: { login: "team" },
  name: "widgets",
  full_name: "team/widgets",
  default_branch: "main",
  private: true,
  html_url: "https://other.example.com/team/widgets",
};
const response = (body: unknown, status = 200) => ({
  status,
  ok: status === 200,
  text: async () => JSON.stringify(body),
});
const verify = () =>
  verifyCredentialValues(provider, {
    selector: "https://" + host,
    publicFields: {},
    secrets: { apiToken: token },
  });

beforeEach(() => {
  safeFetch.mockReset().mockImplementation(async (input: string) => {
    switch (new URL(input).pathname) {
      case "/api/v1/user":
        return response({ login: "operator" });
      case "/api/v1/user/repos":
        return response([project]);
      case "/api/v1/repos/team/widgets":
        return response(project);
      default:
        throw new Error("Unexpected Gitea endpoint");
    }
  });
});

it("keeps saved tokens encrypted and scoped to the workspace and canonical instance", async () => {
  const { organizationId } = await seedOrg();
  const other = await seedOrg();
  const saved = await createCredential(organizationId, {
    provider: provider.id,
    selector: "https://Git.Example.com/",
    name: "Team",
    values: { apiToken: token },
  });
  expect(saved.selector).toBe("https://" + host);
  expect(JSON.stringify(saved)).not.toContain(token);
  const stored = await repos.credential.findById(organizationId, saved.id);
  expect(stored?.secretsEnc).toMatch(/^enc1:/);
  expect(stored?.secretsEnc).not.toContain(token);
  expect(safeFetch.mock.calls.map(([url]) => url)).toEqual([
    "https://git.example.com/api/v1/user/repos?limit=1",
  ]);
  for (const [, options] of safeFetch.mock.calls) {
    expect(options).toMatchObject({
      headers: { Authorization: "token " + token },
      maxRedirects: 0,
      allowPrivate: expect.any(Boolean),
    });
  }

  await createCredential(organizationId, {
    provider: provider.id,
    selector: "https://other.example.com",
    name: "Other",
    values: { apiToken: "different-token" },
  });
  safeFetch.mockClear();
  await expect(giteaCredentials(other.organizationId)).resolves.toEqual([]);
  await expect(projectConnection(other.organizationId)).rejects.toMatchObject({
    statusCode: 403,
  });
  await expect(
    projectConnection(organizationId, "https://unknown.example.com"),
  ).rejects.toMatchObject({ statusCode: 403 });
  await expect(
    updateCredential(organizationId, saved.id, {
      selector: "https://different.example.com",
      values: {},
    }),
  ).rejects.toThrow("Access token is required");
  expect(safeFetch).not.toHaveBeenCalled();

  const result = await projectConnection(organizationId);
  expect(result).toEqual(project);
  expect(safeFetch).toHaveBeenCalledExactlyOnceWith(
    "https://git.example.com/api/v1/repos/team/widgets",
    expect.objectContaining({
      headers: expect.objectContaining({ Authorization: "token " + token }),
    }),
  );
});

it("keeps the token active during outages and stops using it after an access denial", async () => {
  const { organizationId } = await seedOrg();
  const saved = await createCredential(organizationId, {
    provider: provider.id,
    selector: origin,
    name: "Team",
    values: { apiToken: token },
  });
  safeFetch.mockResolvedValueOnce(response({}, 503));
  await expect(verifyCredential(organizationId, saved.id)).rejects.toThrow("Could not verify");
  expect(await giteaCredentials(organizationId)).toEqual([{ origin, token, source: "token" }]);
  safeFetch.mockResolvedValueOnce(response({ message: token }, 401));
  const rejected = await verifyCredential(organizationId, saved.id);
  expect(rejected.status).toBe("invalid");
  expect(JSON.stringify(rejected)).not.toContain(token);
  expect(await giteaCredentials(organizationId)).toEqual([]);
});

it("rejects redirects, malformed results and transport errors without including secrets", async () => {
  safeFetch
    .mockResolvedValueOnce(response({ message: token }, 302))
    .mockResolvedValueOnce(response({ message: token }, 403))
    .mockRejectedValueOnce(new Error(token))
    .mockResolvedValueOnce(response({ error: token }));
  for (let i = 0; i < 4; i++) {
    const verdict = await verify();
    expect(verdict.ok).toBe(false);
    expect(JSON.stringify(verdict)).not.toContain(token);
  }
  expect(safeFetch).toHaveBeenCalledTimes(4);
});

it("validates the origin, API path and header before sending the request", async () => {
  for (const path of [
    "https://foreign.example.com",
    "//foreign.example.com",
    "repos/../user",
    "repos/%2e%2e/user",
    "repos/%252e%252e/user",
    "repos/%2E%2E%2Fuser",
    "user?sudo=admin",
  ]) {
    await expect(giteaRequest({ host, token }, path)).rejects.toMatchObject({ statusCode: 400 });
  }
  await expect(giteaRequest({ host: "user@git.example.com", token }, "user")).rejects.toMatchObject(
    { statusCode: 400 },
  );
  await expect(giteaRequest({ host, token: "bad\nheader" }, "user")).rejects.toMatchObject({
    statusCode: 400,
  });
  expect(safeFetch).not.toHaveBeenCalled();

  safeFetch.mockResolvedValueOnce(response([]));
  await giteaRequest({ host, token }, "repos/team/widgets/branches/" + segment("feature/ui"), {
    ref: "v1&test",
  });
  expect(safeFetch.mock.calls[0][0]).toBe(
    "https://git.example.com/api/v1/repos/team/widgets/branches/feature%2Fui?ref=v1%26test",
  );
});

it("paginates repository results using bounded page numbers", async () => {
  const load = vi.fn(async (page: string) => (page === "1" ? [1, 2] : page === "2" ? [3] : []));
  await expect(allPages(load, { untilEmpty: true })).resolves.toEqual([1, 2, 3]);
  expect(load.mock.calls).toEqual([["1"], ["2"], ["3"]]);
});
