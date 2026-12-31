import { describe, it, expect, afterEach } from "vitest";
import {
  CLOUD_EDGE_REAL_IP_HEADER,
  EDGE_CONTAINER_REAL_IP_CONF_NAME,
  EDGE_CONTAINER_REAL_IP_POLICY_NAME,
  EDGE_CONTAINER_REAL_IP_POLICY_GLOB,
  DEFAULT_EDGE_REAL_IP_HEADER,
  cloudEdgeRealIpConf,
  cloudflareOriginConf,
  cloudEdgeTrustedProxyConf,
  edgeContainerRealIpFiles,
  edgeRealIpConf,
  edgeRealIpHeader,
  edgeTrustedProxies,
  isCloudFrontedHost,
} from "./edge-real-ip";
import { CLOUDFLARE_IPV4, CLOUDFLARE_IPV6 } from "./cloudflare-ips.generated";
import { bakedEdgeNginxConf } from "./edge-baked-conf";
import { ACME_CHALLENGE_URL_PREFIX, OPENRESTY_DEFAULT_PATHS } from "./openresty-lua";

const ENV_KEYS = ["OPENSHIP_EDGE_REAL_IP_HEADER", "OPENSHIP_EDGE_TRUSTED_PROXIES"] as const;

afterEach(() => {
  for (const k of ENV_KEYS) delete process.env[k];
});

describe("which header names the client", () => {
  it("defaults to CF-Connecting-IP, not X-Forwarded-For", () => {
    // This is the difference between spoofable and not. Cloudflare OVERWRITES
    // CF-Connecting-IP but APPENDS to X-Forwarded-For, so XFF arrives partly under client
    // control and a left-to-right read lets a visitor choose their own apparent address —
    // and with it their rate-limit bucket and which ban rules miss them.
    expect(edgeRealIpHeader()).toBe("CF-Connecting-IP");
  });

  it("lets an operator name their own proxy's header", () => {
    process.env.OPENSHIP_EDGE_REAL_IP_HEADER = "X-Forwarded-For";
    expect(edgeRealIpHeader()).toBe("X-Forwarded-For");
  });

  it("refuses a header value that could close the directive and inject another", () => {
    // The value is concatenated into nginx config. An env var is a lower bar than a
    // socket, but it is still not a place to interpolate unvalidated text.
    for (const attack of [
      "X-Real-IP;\n    set_real_ip_from 0.0.0.0/0",
      "X Real IP",
      "X-Real-IP}",
      "a".repeat(200),
    ]) {
      process.env.OPENSHIP_EDGE_REAL_IP_HEADER = attack;
      expect(() => edgeRealIpHeader()).toThrow("OPENSHIP_EDGE_REAL_IP_HEADER");
    }
  });
});

describe("the trusted-proxy list", () => {
  it("is empty unless the operator declares one", () => {
    expect(edgeTrustedProxies()).toEqual([]);
  });

  it("accepts comma- or whitespace-separated v4 and v6 CIDRs", () => {
    process.env.OPENSHIP_EDGE_TRUSTED_PROXIES = "10.0.0.0/8, 192.168.1.1\n2001:db8::/32";
    expect(edgeTrustedProxies()).toEqual(["10.0.0.0/8", "192.168.1.1", "2001:db8::/32"]);
  });

  it("drops a malformed entry rather than emitting it", () => {
    // A bad token fails `nginx -t`, and a failed test means the reload is REFUSED — so one
    // typo in an env var would wedge every route on the box, not just misconfigure trust.
    process.env.OPENSHIP_EDGE_TRUSTED_PROXIES = "10.0.0.0/8, not-an-ip, ; rm -rf /, 1.2.3.4";
    expect(edgeTrustedProxies()).toEqual(["10.0.0.0/8", "1.2.3.4"]);
  });

  it("rejects invalid addresses and prefix lengths before either edge emits them", () => {
    const valid = ["192.0.2.1", "10.0.0.0/32", "2001:db8::/128", "::ffff:192.0.2.1/120"];
    const invalid = [
      "999.1.1.1",
      "deadbeef",
      "127.1",
      "1:::2",
      "10.0.0.0/33",
      "2001:db8::/129",
      "10.0.0.0/-1",
      "10.0.0.0/1/2",
      "fe80::1%eth0",
    ];
    process.env.OPENSHIP_EDGE_TRUSTED_PROXIES = [...valid, ...invalid].join(",");
    expect(edgeTrustedProxies()).toEqual(valid);
    for (const conf of [edgeRealIpConf(), ...edgeContainerRealIpFiles().map(([, content]) => content)]) {
      for (const address of invalid) expect(conf).not.toContain(`set_real_ip_from ${address};`);
    }
  });
});

describe("the emitted config", () => {
  it("trusts every published Cloudflare range and nothing else by default", () => {
    const conf = edgeRealIpConf();
    for (const cidr of [...CLOUDFLARE_IPV4, ...CLOUDFLARE_IPV6]) {
      expect(conf).toContain(`set_real_ip_from ${cidr};`);
    }
    const trusted = [...conf.matchAll(/^set_real_ip_from (\S+);$/gm)].map((m) => m[1]);
    expect(trusted).toHaveLength(CLOUDFLARE_IPV4.length + CLOUDFLARE_IPV6.length);
  });

  it("drops IPv4 and IPv6 catch-alls while retaining individual proxy addresses", () => {
    process.env.OPENSHIP_EDGE_TRUSTED_PROXIES = "0.0.0.0/0, ::/0, 192.0.2.25/0, 2001:db8::42/0, 192.0.2.2";
    expect(edgeTrustedProxies()).toEqual(["192.0.2.2"]);
  });

  it("turns on recursive walking, which is what makes an appended header safe", () => {
    // Inert for single-value CF-Connecting-IP; load-bearing the moment an operator
    // switches to X-Forwarded-For, where the left-hand entries are client-supplied.
    expect(edgeRealIpConf()).toContain("real_ip_recursive on;");
  });

  it("explains itself in the file, for whoever is reading it inside a container", () => {
    const conf = edgeRealIpConf();
    expect(conf).toContain("does NOT mean");
    expect(conf).toMatch(/APPENDS/);
  });
});

describe("a host fronted by Openship Cloud's edge", () => {
  it("recognizes a free <slug>.opsh.io host and nothing else", () => {
    expect(isCloudFrontedHost("myapp.opsh.io")).toBe(true);
    expect(isCloudFrontedHost("MyApp-Web.OPSH.IO.")).toBe(true);
    // A custom domain is fronted by the operator's own DNS (or Cloudflare) and keeps
    // the http-scope CF-Connecting-IP block.
    expect(isCloudFrontedHost("app.example.com")).toBe(false);
    // The apex is not a routable free host, and a lookalike suffix must not match.
    expect(isCloudFrontedHost("opsh.io")).toBe(false);
    expect(isCloudFrontedHost("notopsh.io")).toBe(false);
    expect(isCloudFrontedHost("myapp.opsh.io.evil.com")).toBe(false);
  });

  it("reads X-Real-IP, because that is the header that front overwrites", () => {
    // CF-Connecting-IP is what the http-scope block reads, and Openship Cloud's edge
    // does not send it — inheriting that scope is why every free-domain visitor read as
    // the edge: one rate-limit bucket for the planet, bans that ban the edge, and one
    // country for everyone.
    const conf = cloudEdgeRealIpConf();
    expect(CLOUD_EDGE_REAL_IP_HEADER).toBe("X-Real-IP");
    expect(conf).toContain("real_ip_header X-Real-IP;");
    expect(conf).not.toContain("CF-Connecting-IP;");
  });

  it("trusts only Cloud egress for this header, independently of the custom-domain list", () => {
    process.env.OPENSHIP_EDGE_TRUSTED_PROXIES = "192.0.2.25";
    expect(cloudEdgeRealIpConf()).toContain("set_real_ip_from unix:;");
    expect(cloudEdgeTrustedProxyConf()).toBe("");
    expect(cloudEdgeTrustedProxyConf("0.0.0.0/0 ::/0 invalid")).toBe("");
    const rules = cloudEdgeTrustedProxyConf("198.51.100.1 2001:db8::/48 0.0.0.0/0").trim().split("\n");
    expect(rules.filter(line => line.startsWith("set_real_ip_from"))).toEqual([
      "set_real_ip_from 198.51.100.1;", "set_real_ip_from 2001:db8::/48;",
    ]);
  });

  it("ignores commented-out peers in the origin file", () => {
    expect(cloudEdgeTrustedProxyConf("# 192.0.2.10\n198.51.100.1 # previously 192.0.2.11")).toBe(
      "set_real_ip_from 198.51.100.1;\n",
    );
  });

  it("does not walk the header recursively", () => {
    // The Cloud proxy supplies one address for the visitor.
    expect(cloudEdgeRealIpConf()).toContain("real_ip_recursive off;");
  });

  it("ignores the operator's header override — this front is never their proxy", () => {
    // OPENSHIP_EDGE_REAL_IP_HEADER describes what the OPERATOR put in front of the box.
    // A *.opsh.io host is served by Cloud's edge whatever else is installed, so honouring
    // that value here would read a header nothing sets.
    process.env.OPENSHIP_EDGE_REAL_IP_HEADER = "True-Client-IP";
    expect(cloudEdgeRealIpConf()).toContain("real_ip_header X-Real-IP;");
  });

  it("indents every line so it can be dropped into a server block", () => {
    for (const line of cloudEdgeRealIpConf().split("\n").filter(Boolean)) {
      expect(line.startsWith("    ")).toBe(true);
    }
  });

  it("keeps the blanket trust OUT of the http-scope block", () => {
    // The one thing that must not leak. http scope covers every custom domain on the box,
    // where the peer list IS the security property: trusting any peer there would let a
    // visitor to any site pick their own rate-limit bucket and dodge IP bans.
    const http = edgeRealIpConf();
    expect(http).not.toContain("set_real_ip_from 0.0.0.0/0;");
    expect(http).not.toContain("set_real_ip_from ::/0;");
    expect(http).toContain(`set_real_ip_from ${CLOUDFLARE_IPV4[0]};`);
  });
});

describe("mixed container edge versions", () => {
  it("loads the policy once outside the legacy vhost glob", () => {
    const conf = bakedEdgeNginxConf();
    const policy = `include ${OPENRESTY_DEFAULT_PATHS.sitesDir}/${EDGE_CONTAINER_REAL_IP_POLICY_GLOB};`;
    expect(conf.split(policy)).toHaveLength(2);
    expect(conf.indexOf(policy)).toBeGreaterThan(conf.indexOf("http {"));
    expect(conf.indexOf(policy)).toBeLessThan(conf.indexOf("server {"));
    expect(EDGE_CONTAINER_REAL_IP_POLICY_NAME).not.toMatch(/\.conf$/);
    expect(EDGE_CONTAINER_REAL_IP_CONF_NAME).toMatch(/\.conf$/);
    expect(conf).not.toMatch(/^\s*real_ip_header /m);
  });

  it("only grants operator trust to legacy images for their baked header", () => {
    process.env.OPENSHIP_EDGE_TRUSTED_PROXIES = "172.17.0.0/16, fd00::/8";
    process.env.OPENSHIP_EDGE_REAL_IP_HEADER = "X-Forwarded-For";
    const files = new Map(edgeContainerRealIpFiles());
    expect(files.get(EDGE_CONTAINER_REAL_IP_CONF_NAME)).not.toContain("set_real_ip_from");
    const custom = files.get(EDGE_CONTAINER_REAL_IP_POLICY_NAME)!;
    expect(files.get(EDGE_CONTAINER_REAL_IP_CONF_NAME)).toContain("map $remote_addr $openship_custom_real_ip_enabled ");
    expect(custom).toContain("map $openship_custom_real_ip_enabled ");
    expect(custom).toContain("real_ip_header X-Forwarded-For;");
    expect(custom).toContain("set_real_ip_from 172.17.0.0/16;");
    expect(custom).toContain("set_real_ip_from fd00::/8;");
    delete process.env.OPENSHIP_EDGE_REAL_IP_HEADER;
    expect(new Map(edgeContainerRealIpFiles()).get(EDGE_CONTAINER_REAL_IP_CONF_NAME)).toContain("set_real_ip_from fd00::/8;");
  });

  it("requires explicit proxy trust for a custom header", () => {
    process.env.OPENSHIP_EDGE_REAL_IP_HEADER = "X-Visitor-IP";
    process.env.OPENSHIP_EDGE_TRUSTED_PROXIES = "192.0.2.10";
    const conf = edgeRealIpConf();
    expect(conf).toContain("real_ip_header X-Visitor-IP;");
    expect(conf).toContain("set_real_ip_from 192.0.2.10;");
    expect(conf).not.toContain(`set_real_ip_from ${CLOUDFLARE_IPV4[0]};`);
    // Image defaults are independent of the environment of the builder.
    const defaults = edgeRealIpConf(DEFAULT_EDGE_REAL_IP_HEADER, []);
    expect(defaults).toContain("real_ip_header CF-Connecting-IP;");
    expect(defaults).toContain(`set_real_ip_from ${CLOUDFLARE_IPV4[0]};`);
    expect(defaults).not.toContain("192.0.2.10");
  });
});

it("restricts origins to the original peer using only the built-in IPv4 and IPv6 ranges", () => {
  process.env.OPENSHIP_EDGE_TRUSTED_PROXIES = "192.0.2.0/24";
  const conf = cloudflareOriginConf(ACME_CHALLENGE_URL_PREFIX);
  expect(conf).toContain("geo $realip_remote_addr $openship_direct_peer");
  expect(conf).not.toContain("192.0.2.");
  expect(conf).not.toContain("$http_");
  for (const cidr of [...CLOUDFLARE_IPV4, ...CLOUDFLARE_IPV6]) expect(conf).toContain(`${cidr} 0;`);
  expect(conf).toContain("~^1:/[.]well-known/acme-challenge/[A-Za-z0-9_-]+$ 0;");
});
