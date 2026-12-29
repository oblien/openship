import { generateKeyPairSync } from "node:crypto";
import type { AddressInfo } from "node:net";
import { Server, utils, type KexAlgorithm } from "ssh2";
import { describe, expect, it, vi } from "vitest";
import { connectSshClient } from "./ssh-client";
import { describeSshConnectFailure } from "./ssh-support";

const hybrid = "mlkem768x25519-sha256";
const classic = "curve25519-sha256";
const [major, minor] = process.versions.node.split(".").map(Number);
// Node 22 remains supported for the SDK. On the API runtime, a missing
// hybrid implementation should fail the handshake test rather than skip it.
const supportsHybrid = major! > 24 || (major === 24 && minor! >= 7);

describe("SSH key exchange", () => {
  const hostKey = generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey
    .export({ type: "pkcs1", format: "pem" }).toString();
  const parsed = utils.parseKey(hostKey);
  if (parsed instanceof Error || Array.isArray(parsed)) throw new Error("Invalid fixture key");
  const pin = parsed.getPublicSSH();

  it.each([
    { offer: [classic], expected: classic },
    { offer: [classic, hybrid], expected: hybrid },
    { offer: [hybrid], expected: hybrid },
  ].filter(({ expected }) => supportsHybrid || expected === classic))(
    "negotiates $expected when the server offers $offer and checks the host key",
    async ({ offer, expected }) => {
      const negotiated = vi.fn();
      const authenticated = vi.fn();
      const server = new Server({
        hostKeys: [hostKey],
        // @types/ssh2 1.x predates the hybrid algorithm supported by ssh2 2.x.
        algorithms: { kex: offer as KexAlgorithm[] },
      }, (peer) => {
        peer.on("error", () => {}); // expected when the client rejects a pin
        peer.on("handshake", ({ kex }) => negotiated(kex));
        peer.on("authentication", (ctx) => {
          authenticated();
          ctx.accept();
        });
      });
      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
      const target = { host: "127.0.0.1", port: (server.address() as AddressInfo).port, username: "test" };
      try {
        const client = await connectSshClient({ ...target, hostVerifier: key => key.equals(pin) });
        client.end();
        expect(negotiated).toHaveBeenCalledWith(expected);
        expect(authenticated).toHaveBeenCalled();
        authenticated.mockClear();
        await expect(connectSshClient({ ...target, hostVerifier: () => false })).rejects.toThrow(/host key verification failed/i);
        expect(authenticated).not.toHaveBeenCalled();
      } finally {
        await new Promise<void>(resolve => server.close(() => resolve()));
      }
    },
  );

  it("distinguishes an unsupported exchange from an unreachable server", () => {
    const error = "Handshake failed: no matching key exchange algorithm";
    const message = describeSshConnectFailure({ host: "example.test" }, error);
    expect(message).toContain("KexAlgorithms");
    expect(message).toContain(error);
    expect(message).not.toMatch(/firewall|security group/i);
  });
});
