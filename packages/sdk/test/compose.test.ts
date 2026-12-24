import { expect, it } from "vitest";
import { normalizeComposeServices } from "../src/compose";

it("preserves replica counts and private ports through normalized Compose sync", () => {
  const [service] = normalizeComposeServices({ services: { api: { image: "app:stable", scale: 3, deploy: { replicas: 3 }, expose: [8080] } } }, "/tmp");
  expect(service?.replicas).toBe(3);
  expect(service?.advanced?.expose).toEqual(["8080/tcp"]);
  expect(service?.ports ?? []).toEqual([]);
  expect(() => normalizeComposeServices({ services: { api: { image: "app:stable", scale: 2, deploy: { replicas: 3 } } } }, "/tmp")).toThrow(/agree/);
});

// `docker compose config` normalizes every healthcheck to the explicit array
// form (`["CMD-SHELL", ...]`) and every depends_on entry to `{condition, ...}`.
// The sync mapper used to drop both — a synced stack deployed without its
// health checks and without the healthy-ordered startup the file declared.
it("preserves healthcheck and long-form depends_on conditions in CLI and SDK Compose sync", () => {
  const [db, api] = normalizeComposeServices(
    {
      services: {
        db: {
          image: "postgres:16",
          healthcheck: {
            test: ["CMD-SHELL", "pg_isready -U app"],
            interval: "5s",
            timeout: "3s",
            retries: 12,
            start_period: "10s",
          },
        },
        api: {
          image: "api:test",
          depends_on: {
            db: { condition: "service_healthy", required: true },
            migrate: { condition: "service_completed_successfully" },
          },
        },
      },
    },
    "/tmp",
  );
  expect(db?.advanced?.healthcheck).toEqual({
    test: "pg_isready -U app",
    interval: "5s",
    timeout: "3s",
    retries: 12,
    startPeriod: "10s",
  });
  expect(api?.dependsOn).toEqual(["db", "migrate"]);
  expect(api?.advanced?.dependsOnConditions).toEqual({
    db: "service_healthy",
    migrate: "service_completed_successfully",
  });
});

it("keeps service_started dependencies unconditional in CLI and SDK Compose sync", () => {
  const [service] = normalizeComposeServices(
    {
      services: {
        api: {
          image: "api:test",
          depends_on: { db: { condition: "service_started", required: true } },
        },
      },
    },
    "/tmp",
  );
  expect(service?.dependsOn).toEqual(["db"]);
  expect(service?.advanced?.dependsOnConditions).toBeUndefined();
});

it("normalizes healthcheck test forms the way the import wizard does", () => {
  const [exec, disabled] = normalizeComposeServices(
    {
      services: {
        exec: { image: "app:test", healthcheck: { test: ["CMD", "/bin/check", "--flag"] } },
        disabled: { image: "app:test", healthcheck: { test: ["NONE"] } },
      },
    },
    "/tmp",
  );
  expect(exec?.advanced?.healthcheck?.test).toEqual(["/bin/check", "--flag"]);
  expect(disabled?.advanced?.healthcheck).toEqual({ disable: true });
});

it("refuses an unsupported depends_on condition instead of dropping it", () => {
  expect(() =>
    normalizeComposeServices(
      {
        services: {
          api: { image: "api:test", depends_on: { db: { condition: "service_restarted" } } },
        },
      },
      "/tmp",
    ),
  ).toThrow(/cannot deploy faithfully/);
});

it("preserves private shared memory for CLI and SDK Compose sync", () => {
  const [service] = normalizeComposeServices({ services: { vllm: { image: "vllm:test", shm_size: "2g", gpus: "all" } } }, "/tmp");
  expect(service?.advanced?.shmSize).toBe(2147483648);
  expect(() => normalizeComposeServices({ services: { vllm: { image: "vllm:test", shm_size: "wrong" } } }, "/tmp")).toThrow(/cannot deploy faithfully/);
});

it("keeps Compose host mappings in the SDK sync payload", () => {
  const [service] = normalizeComposeServices(
    {
      services: {
        webmail: { image: "webmail:test", extra_hosts: { "mail.example.com": "host-gateway" } },
      },
    },
    "/tmp",
  );
  expect(service?.advanced?.extraHosts).toEqual({ "mail.example.com": "host-gateway" });
});
it("refuses invalid Compose host mappings instead of dropping them", () => {
  expect(() =>
    normalizeComposeServices(
      { services: { webmail: { image: "webmail:test", extra_hosts: { mail: "invalid" } } } },
      "/tmp",
    ),
  ).toThrow(/addresses/);
});

it("retains every GPU group and the legacy runtime in SDK/CLI Compose sync", () => {
  const [service] = normalizeComposeServices(
    {
      services: {
        inference: {
          image: "nvidia/cuda",
          runtime: "nvidia",
          environment: { NVIDIA_VISIBLE_DEVICES: "0" },
          deploy: {
            resources: {
              reservations: {
                devices: [{ driver: "nvidia", device_ids: ["0"], capabilities: ["gpu"] }],
              },
            },
          },
          gpus: [{ driver: "nvidia", device_ids: ["1"] }],
        },
      },
    },
    "/tmp",
  );
  expect(service?.advanced).toMatchObject({
    runtime: "nvidia",
    gpus: [
      { driver: "nvidia", deviceIds: ["0"], capabilities: ["gpu"] },
      { driver: "nvidia", deviceIds: ["1"], capabilities: ["gpu"] },
    ],
  });
  expect(service?.environment).toEqual({ NVIDIA_VISIBLE_DEVICES: "0" });
});

it.each([
  { driver: "amd", count: 1 },
  { driver: "nvidia", count: "wrong" },
  { device_ids: ["0"], count: 1 },
  { device_ids: ["example.com/host-device=root"] },
])("refuses invalid GPU selectors before CLI sync can upload partial configuration", (request) => {
  expect(() =>
    normalizeComposeServices(
      { services: { inference: { image: "nvidia/cuda", gpus: [request] } } },
      "/tmp",
    ),
  ).toThrow(/cannot deploy faithfully/);
});

it("keeps combined long-form volume modes in CLI and SDK Compose sync", () => {
  const [service] = normalizeComposeServices(
    {
      services: {
        app: {
          image: "app:test",
          volumes: [
            {
              type: "bind",
              source: "/host/data",
              target: "/data",
              read_only: true,
              bind: { selinux: "z" },
            },
            {
              type: "volume",
              source: "cache",
              target: "/cache",
              read_only: true,
              volume: { nocopy: true },
            },
          ],
        },
      },
    },
    "/tmp",
  );
  expect(service?.volumes).toEqual(["/host/data:/data:ro,z", "cache:/cache:ro,nocopy"]);
});

it("keeps dependency names from normalized Compose JSON literal", () => {
  const [service] = normalizeComposeServices(
    { services: { api: { image: "app", depends_on: ["$db", "cache"] } } },
    "/repo",
  );
  expect(service?.dependsOn).toEqual(["$db", "cache"]);
});
