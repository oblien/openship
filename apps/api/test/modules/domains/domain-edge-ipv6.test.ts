import "../mail/_setup-env";
import { describe, expect, it } from "vitest";
import { selectDomainIpv6 } from "@repo/platform/engine/modules/domains/domain-edge-ipv6";

const address = (ip: string, flags = "") => `2: eth0 inet6 ${ip}/64 scope global ${flags}`;

describe("app domain IPv6 address selection", () => {
  it("chooses a stable global address and ignores private and unusable ones", () => {
    expect(selectDomainIpv6([
      address("2606:4700:100::8"),
      address("2606:4700:100::9", "temporary dynamic"),
      address("2606:4700:100::a", "tentative"),
      address("2606:4700:100::b", "deprecated"),
      address("fd99::1"),
      address("::ffff:1.1.1.1"),
      address("2001:db8::8"),
    ].join("\n"))).toBe("2606:4700:100::8");
  });

  it("uses the configured address to disambiguate multiple global addresses", () => {
    const addresses = [address("2606:4700:100::8"), address("2606:4700:100::9")].join("\n");
    expect(selectDomainIpv6(addresses)).toBeNull();
    expect(selectDomainIpv6(addresses, "[2606:4700:100::9]")).toBe("2606:4700:100::9");
    expect(selectDomainIpv6("")).toBeNull();
  });
});
