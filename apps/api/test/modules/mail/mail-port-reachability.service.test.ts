import "./_setup-env";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { HostListener, PortScanResult } from "@repo/adapters";

import {
  checkMailPortReachability,
  clearMailPortReachabilityCache,
  mailReachabilityFailureMessage,
} from "@repo/platform/engine/modules/mail/mail-port-reachability.service";

const executor = {} as never;

function listener(port: number, exposed = true): HostListener {
  return {
    proto: "tcp",
    family: "ipv4",
    address: exposed ? "0.0.0.0" : "127.0.0.1",
    port,
    exposed,
    pid: 1,
    process: "master",
    service: null,
  };
}

function scan(listeners: HostListener[], scanned = true): PortScanResult {
  return {
    listeners,
    totalCount: listeners.length,
    exposedCount: listeners.filter((row) => row.exposed).length,
    source: "ss",
    scanned,
  };
}

const cloudflareAddress = "172.67.171.199";
const allListeners = [25, 465, 587, 993].map((port) => listener(port));

function checkPublicAddress(address: string, timeouts: number[], listeners = allListeners) {
  return checkMailPortReachability(executor, "mail.example.com", {
    dependencies: {
      scan: async () => scan(listeners),
      resolvePublicAddress: async () => address,
      probe: async (_host, ports) =>
        ports.map((port) => ({
          port,
          result: timeouts.includes(port)
            ? { ok: false as const, reason: "timeout" as const, message: "no response within 1500ms" }
            : { ok: true as const },
        })),
    },
  });
}

beforeEach(() => {
  clearMailPortReachabilityCache();
});

describe("mail public-port reachability", () => {
  it("requires both a public listener and an off-box TCP handshake", async () => {
    const probe = vi.fn(async (_host: string, ports: readonly number[]) =>
      ports.map((port) => ({ port, result: { ok: true as const } })),
    );

    const result = await checkMailPortReachability(executor, "mail.example.com", {
      dependencies: {
        scan: vi.fn(async () => scan(allListeners)),
        resolvePublicAddress: vi.fn(async () => "203.0.113.10"),
        probe,
      },
    });

    expect(result.status).toBe("ok");
    expect(result.ports).toHaveLength(4);
    expect(result.ports.every((port) => port.status === "reachable")).toBe(true);
    expect(probe).toHaveBeenCalledWith("203.0.113.10", [25, 465, 587, 993], {
      timeoutMs: 1_500,
      concurrency: 4,
      maxPorts: 4,
    });
  });

  it("diagnoses a dropped public connection as upstream blocking, not a stopped daemon", async () => {
    const result = await checkMailPortReachability(executor, "mail.example.com", {
      dependencies: {
        scan: vi.fn(async () => scan(allListeners)),
        resolvePublicAddress: vi.fn(async () => "203.0.113.10"),
        probe: vi.fn(async (_host, ports) =>
          ports.map((port) => ({
            port,
            result:
              port === 465
                ? { ok: false as const, reason: "timeout" as const, message: "no response" }
                : { ok: true as const },
          })),
        ),
      },
    });

    expect(result.status).toBe("fail");
    expect(result.ports.find((port) => port.port === 465)).toMatchObject({
      status: "blocked",
      listening: true,
      exposed: true,
      reachable: false,
      failure: "timeout",
    });
    expect(mailReachabilityFailureMessage(result)).toMatch(/provider firewall|security group/i);
  });

  it.each([false, true])("distinguishes a missing worker IPv6 interface from a failed public route (IPv6 %s)", async (hasIPv6) => {
    const result = await checkMailPortReachability(executor, "mail.example.com", {
      dependencies: {
        scan: async () => scan(allListeners),
        resolvePublicAddress: async () => "2001:db8::10",
        interfaces: () => ({ eth0: hasIPv6 ? [{
          family: "IPv6", address: "2001:db8::1", scopeid: 0, internal: false,
          netmask: "ffff:ffff:ffff:ffff::", cidr: "2001:db8::1/64", mac: "02:00:00:00:00:01",
        }] : [] }),
        probe: async (_host, ports) => ports.map(port => ({
          port, result: { ok: false, reason: "no_route", code: "ENETUNREACH" },
        })),
      },
    });
    expect(result.status).toBe(hasIPv6 ? "fail" : "unknown");
    expect(result.ports.map(p => p.reachable)).toEqual(Array(4).fill(hasIPv6 ? false : null));
  });

  it.each(["203.0.113.10", cloudflareAddress])(
    "keeps inbound TCP 25 unverified when only its probe times out at %s",
    async (address) => {
      const result = await checkPublicAddress(address, [25]);

      expect(result.status).toBe("unknown");
      expect(result.ports.find((port) => port.port === 25)).toMatchObject({
        status: "blocked",
        listening: true,
        exposed: true,
        reachable: false,
        failure: "timeout",
        detail: "no response within 1500ms",
      });
      expect(
        result.ports.filter((port) => port.port !== 25).every((port) => port.status === "reachable"),
      ).toBe(true);
      expect(result.detail).toMatch(/independent host|another mail provider/i);
      expect(result.detail).toContain("Sending tab");
      expect(result.detail).toContain("outgoing mail only");
      expect(mailReachabilityFailureMessage(result)).toBe(result.detail);
    },
  );

  it.each(["refused", "unresolved", "no_route", "error"] as const)(
    "does not forgive a non-timeout inbound TCP 25 failure: %s",
    async (failure) => {
      const result = await checkMailPortReachability(executor, "mail.example.com", {
        dependencies: {
          scan: vi.fn(async () => scan(allListeners)),
          resolvePublicAddress: vi.fn(async () => "203.0.113.10"),
          probe: vi.fn(async (_host, ports) =>
            ports.map((port) => ({
              port,
              result: port === 25 ? { ok: false as const, reason: failure } : { ok: true as const },
            })),
          ),
        },
      });

      expect(result.status).toBe("fail");
      expect(result.ports.find((port) => port.port === 25)).toMatchObject({
        status: "blocked",
        failure,
        reachable: false,
      });
      expect(result.detail).toBeUndefined();
    },
  );

  it.each([465, 587, 993])(
    "still fails when TCP 25 and client port %s both time out",
    async (clientPort) => {
      const result = await checkMailPortReachability(executor, "mail.example.com", {
        dependencies: {
          scan: vi.fn(async () => scan(allListeners)),
          resolvePublicAddress: vi.fn(async () => "203.0.113.10"),
          probe: vi.fn(async (_host, ports) =>
            ports.map((port) => ({
              port,
              result:
                port === 25 || port === clientPort
                  ? { ok: false as const, reason: "timeout" as const }
                  : { ok: true as const },
            })),
          ),
        },
      });

      expect(result.status).toBe("fail");
      expect(result.ports.find((port) => port.port === clientPort)?.status).toBe("blocked");
    },
  );

  it.each([465, 587, 993])(
    "requires a successful handshake from client port %s",
    async (clientPort) => {
      const result = await checkMailPortReachability(executor, "mail.example.com", {
        dependencies: {
          scan: vi.fn(async () => scan(allListeners)),
          resolvePublicAddress: vi.fn(async () => "203.0.113.10"),
          probe: vi.fn(async (_host, ports) =>
            ports
              .filter((port) => port !== clientPort)
              .map((port) => ({
                port,
                result:
                  port === 25
                    ? { ok: false as const, reason: "timeout" as const }
                    : { ok: true as const },
              })),
          ),
        },
      });

      expect(result.status).toBe("fail");
      expect(result.ports.find((port) => port.port === clientPort)?.status).toBe("unknown");
    },
  );

  it.each(["not_listening", "not_exposed"] as const)(
    "still fails when inbound TCP 25 is %s",
    async (status) => {
      const listeners = allListeners.filter((row) => row.port !== 25);
      if (status === "not_exposed") listeners.push(listener(25, false));
      const probe = vi.fn(async (_host: string, ports: readonly number[]) =>
        ports.map((port) => ({ port, result: { ok: true as const } })),
      );
      const result = await checkMailPortReachability(executor, "mail.example.com", {
        dependencies: {
          scan: vi.fn(async () => scan(listeners)),
          resolvePublicAddress: vi.fn(async () => "203.0.113.10"),
          probe,
        },
      });

      expect(result.status).toBe("fail");
      expect(result.ports.find((port) => port.port === 25)?.status).toBe(status);
      expect(probe.mock.calls[0]?.[1]).not.toContain(25);
    },
  );

  it("does not waste an external probe on a port with no listener", async () => {
    const probe = vi.fn(async (_host: string, ports: readonly number[]) =>
      ports.map((port) => ({ port, result: { ok: true as const } })),
    );
    const result = await checkMailPortReachability(executor, "mail.example.com", {
      dependencies: {
        scan: vi.fn(async () => scan(allListeners.filter((row) => row.port !== 993))),
        resolvePublicAddress: vi.fn(async () => "203.0.113.10"),
        probe,
      },
    });

    expect(result.ports.find((port) => port.port === 993)?.status).toBe("not_listening");
    expect(probe.mock.calls[0]?.[1]).not.toContain(993);
    expect(mailReachabilityFailureMessage(result, [993])).toMatch(/Local mail listener problem/i);
    expect(mailReachabilityFailureMessage(result, [993])).not.toMatch(/provider firewall/i);
  });

  it("coalesces the 10-second health poll into one network sweep per minute", async () => {
    const scanHost = vi.fn(async () => scan(allListeners));
    const dependencies = {
      scan: scanHost,
      resolvePublicAddress: vi.fn(async () => "203.0.113.10"),
      probe: vi.fn(async (_host: string, ports: readonly number[]) =>
        ports.map((port) => ({ port, result: { ok: true as const } })),
      ),
    };

    const [first, second] = await Promise.all([
      checkMailPortReachability(executor, "mail.example.com", {
        cacheKey: "server-1",
        dependencies,
      }),
      checkMailPortReachability(executor, "mail.example.com", {
        cacheKey: "server-1",
        dependencies,
      }),
    ]);

    expect(first).toBe(second);
    expect(scanHost).toHaveBeenCalledTimes(1);
    expect(dependencies.probe).toHaveBeenCalledTimes(1);
  });

  it.each([cloudflareAddress, "2606:4700:3031::6815:37ad"])(
    "suggests checking the proxy when all mail ports time out at %s",
    async (address) => {
      const result = await checkPublicAddress(address, [25, 465, 587, 993]);

      expect(result.status).toBe("fail");
      const message = mailReachabilityFailureMessage(result);
      expect(message).toContain(`mail.example.com resolves to Cloudflare (${address})`);
      expect(message).toContain("DNS only");
      expect(message).not.toMatch(/firewall|security group/i);
      expect(result.detail).toBe(message);
      expect(result.ports.every((port) => port.detail === "no response within 1500ms")).toBe(true);
      expect(mailReachabilityFailureMessage(result, [465])).toBe(message);
    },
  );

  it.each(["not_listening", "not_exposed"] as const)(
    "keeps a local %s failure separate from a Cloudflare route",
    async (status) => {
      const listeners = allListeners.filter((row) => row.port !== 993);
      if (status === "not_exposed") listeners.push(listener(993, false));
      const result = await checkPublicAddress(cloudflareAddress, [], listeners);

      expect(result.status).toBe("fail");
      expect(result.detail).toBeUndefined();
      expect(mailReachabilityFailureMessage(result)).toContain("Local mail listener problem");
    },
  );

  it("keeps local and public failures separate when checking a single port", async () => {
    const listeners = allListeners.filter((row) => row.port !== 993);
    const result = await checkPublicAddress(cloudflareAddress, [25, 465, 587], listeners);

    expect(mailReachabilityFailureMessage(result, [993])).not.toContain("Cloudflare");
    expect(mailReachabilityFailureMessage(result, [465])).toContain("DNS only");
    expect(mailReachabilityFailureMessage(result)).toContain("Local mail listener problem");
    expect(mailReachabilityFailureMessage(result)).toContain("Cloudflare");
  });

  it("does not advise switching off the proxy when some mail ports respond", async () => {
    const result = await checkPublicAddress(cloudflareAddress, [993]);

    expect(result.status).toBe("fail");
    expect(result.detail).toContain("Spectrum");
    expect(result.detail).not.toContain("DNS only");
    expect(mailReachabilityFailureMessage(result, [993])).toBe(result.detail);
  });

  it("stays quiet about Cloudflare when the proxied address does accept mail", async () => {
    const result = await checkPublicAddress(cloudflareAddress, []);

    expect(result.status).toBe("ok");
    expect(result.detail).toBeUndefined();
  });

  it("keeps an unavailable public-DNS probe unknown rather than inventing a firewall outage", async () => {
    const result = await checkMailPortReachability(executor, "mail.example.com", {
      dependencies: {
        scan: vi.fn(async () => scan(allListeners)),
        resolvePublicAddress: vi.fn(async () => {
          throw new Error("Public DNS has no A or AAAA address");
        }),
        probe: vi.fn(),
      },
    });

    expect(result.status).toBe("unknown");
    expect(result.ports.every((port) => port.status === "unknown")).toBe(true);
    expect(result.detail).toMatch(/Public DNS/i);
  });
});
