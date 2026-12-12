import { generateKeyPairSync, verify } from "node:crypto";
import { expect, vi } from "vitest";

/** Stateful Google REST fixture. Every provider mutation goes through the actual compute adapter. */
export function googleComputeFixture(ip: string, hostKey: string) {
  const project = "fixture-project";
  const zone = "us-central1-a";
  const email = "openship@fixture-project.iam.gserviceaccount.com";
  const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const serviceAccountKey = JSON.stringify({
    type: "service_account",
    client_email: email,
    private_key: privateKey.export({ format: "pem", type: "pkcs8" }).toString(),
    token_uri: "https://untrusted.invalid/token",
  });
  const state = { loginKey: "", bootReady: false, creates: 0, osLogin: false, denyVm: false, projectOwner: false };
  // The fixture retains the exact JSON attributes submitted by the adapter.
  const items = new Map<string, Record<string, any>>();
  const operations = new Map<
    string,
    { status: string; clientOperationId: string; error?: { errors: { code: string }[] } }
  >();
  const origin = "https://compute.googleapis.com";
  const endpoint = origin + "/compute/v1/";
  const prefix = "/compute/v1/projects/" + project;
  const type = (name: string) => ({ name, guestCpus: 2, memoryMb: 4096 });
  const external = {
    id: "788",
    name: "production",
    status: "RUNNING",
    machineType: "zones/" + zone + "/machineTypes/e2-medium",
    networkInterfaces: [{ accessConfigs: [{ natIP: ip }] }],
  };
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const url = new URL(String(input));
    const method = init?.method ?? "GET";
    if (url.href === "https://oauth2.googleapis.com/token") {
      const jwt = new URLSearchParams(String(init?.body)).get("assertion")!.split(".");
      expect(
        verify(
          "RSA-SHA256",
          Buffer.from(jwt.slice(0, 2).join(".")),
          publicKey,
          Buffer.from(jwt[2], "base64url"),
        ),
      ).toBe(true);
      const claims = JSON.parse(Buffer.from(jwt[1], "base64url").toString());
      expect(claims).toMatchObject({ iss: email, aud: url.href });
      expect(["https://www.googleapis.com/auth/compute", "https://www.googleapis.com/auth/cloud-platform"]).toContain(claims.scope);
      return Response.json({ access_token: claims.scope.endsWith("/compute") ? "fixture-token" : "fixture-iam-token", expires_in: 3600 });
    }
    if (url.origin === "https://cloudresourcemanager.googleapis.com") {
      expect(method).toBe("POST");
      expect(new Headers(init?.headers).get("authorization")).toBe("Bearer fixture-iam-token");
      if (url.pathname === "/v1/projects/" + project + ":getIamPolicy")
        return Response.json({ bindings: [{ role: "roles/owner", members: [state.projectOwner ? "serviceAccount:" + email : "user:other@example.test"] }] });
      expect(url.pathname).toBe("/v1/projects/" + project + ":testIamPermissions");
      expect(JSON.parse(String(init?.body)).permissions).toEqual(["resourcemanager.projects.setIamPolicy"]);
      return Response.json({ permissions: state.projectOwner ? ["resourcemanager.projects.setIamPolicy"] : [] });
    }
    expect(url.origin).toBe(origin);
    expect(url.pathname.startsWith(prefix)).toBe(true);
    expect(new Headers(init?.headers).get("authorization")).toBe("Bearer fixture-token");
    const path = url.pathname.slice(prefix.length).replace(/^\//, "");
    if (method === "GET") {
      if (path === "")
        return Response.json({
          name: project,
          commonInstanceMetadata: {
            items: [{ key: "enable-oslogin", value: String(state.osLogin) }],
          },
        });
      if (path === "regions/us-central1") return Response.json({ zones: ["zones/" + zone] });
      if (path.endsWith("/machineTypes"))
        return Response.json({ items: ["e2-medium", "e2-standard-2", "t2a-standard-1"].map(type) });
      if (/\/machineTypes\/e2-(medium|standard-2)$/.test(path))
        return Response.json(type(path.split("/").at(-1)!));
      if (path === "aggregated/operations")
        return Response.json({ items: { global: { operations: [...operations.values()] } } });
      if (path === "aggregated/instances")
        return Response.json({ items: { ["zones/" + zone]: { instances: [external] } } });
      if (path === "global/firewalls")
        return Response.json({
          items: [...items]
            .filter(([key]) => key.startsWith("global/firewalls/"))
            .map(([, v]) => v),
        });
      if (path.endsWith("/serialPort"))
        return Response.json({
          contents: state.bootReady ? "OPENSHIP_SSH_HOST_KEY=" + hostKey : "",
        });
      return items.has(path) ? Response.json(items.get(path)) : Response.json({}, { status: 404 });
    }
    const requestId = url.searchParams.get("requestId")!;
    expect(requestId).toMatch(/^[0-9a-f-]{36}$/);
    const previous = operations.get(requestId);
    if (previous) return Response.json(previous);
    const body = init?.body ? JSON.parse(String(init.body)) : {};
    const key = path + "/" + body.name;
    if (state.denyVm && method === "POST" && path.endsWith("/instances")) {
      operations.set(requestId, {
        status: "DONE",
        clientOperationId: requestId,
        error: { errors: [{ code: "QUOTA_EXCEEDED" }] },
      });
      return Response.json({ status: "PENDING", clientOperationId: requestId });
    }
    if (method === "POST" && /\/(networks|subnetworks|addresses|firewalls|instances)$/.test(path)) {
      expect(items.has(key)).toBe(false);
      items.set(key, { ...body, id: "991" });
      const item = items.get(key)!;
      if (path.endsWith("/firewalls")) item.network = endpoint + body.network;
      if (path.endsWith("/addresses")) item.address = ip;
      if (path.endsWith("/instances")) {
        expect(body.networkInterfaces[0].accessConfigs[0].natIP).toBe(ip);
        expect(body.disks[0]).toMatchObject({
          autoDelete: true,
          initializeParams: { diskSizeGb: "50" },
        });
        expect(body.serviceAccounts).toEqual([]);
        const script = body.metadata.items.find(
          (i: { key: string }) => i.key === "user-data",
        ).value;
        expect(script).toContain("OPENSHIP_SSH_HOST_KEY=");
        expect(script).not.toMatch(/docker|apt-get|PRIVATE KEY/);
        state.loginKey = /ssh-rsa ([a-zA-Z0-9+/=]+) openship/.exec(script)![1];
        state.creates++;
        item.status = "RUNNING";
      }
    } else if (method === "POST" && /\/(start|stop|setMachineType)$/.test(path)) {
      const vm = items.get(path.slice(0, path.lastIndexOf("/")))!;
      if (path.endsWith("/setMachineType")) {
        expect(vm.status).toBe("TERMINATED");
        vm.machineType = body.machineType;
      } else vm.status = path.endsWith("/stop") ? "TERMINATED" : "RUNNING";
    } else if (method === "PATCH" && path.startsWith("global/firewalls/"))
      Object.assign(items.get(path)!, body);
    else if (method === "DELETE") expect(items.delete(path)).toBe(true);
    else throw new Error("Unexpected Compute Engine mutation " + method + " " + path);
    const operation = { status: "DONE", clientOperationId: requestId };
    operations.set(requestId, operation);
    if (method === "POST" && path.endsWith("/instances"))
      throw new Error("Response lost after VM insert");
    return Response.json(operation);
  });
  return { project, serviceAccountKey, items, state };
}
