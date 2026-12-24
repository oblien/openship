import { expect, it, vi } from "vitest";
import { OpenshipClient } from "../src/client";

it("reads the selected server's firewall rules through the SDK", async () => {
  const disabled = { all: false, ranges: [] };
  const firewall = {
    revision: 7,
    edgeSeparated: true,
    private: disabled,
    edge: { all: false, ranges: [{ start: 3000, end: 3000 }] },
    publicTcp: disabled,
  };
  const fetcher = vi.fn(async () => Response.json({ data: firewall }));
  const ship = new OpenshipClient({ baseUrl: "https://ship.test", fetch: fetcher });

  expect(await ship.servers.getFirewall("server/a")).toEqual(firewall);
  expect(fetcher).toHaveBeenCalledWith(
    "https://ship.test/api/system/servers/server%2Fa/firewall",
    expect.objectContaining({ method: "GET" }),
  );
});
