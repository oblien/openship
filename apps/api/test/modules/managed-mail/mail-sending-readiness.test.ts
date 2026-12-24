import { expect, it, vi } from "vitest";
import { OblienError } from "@repo/adapters";
import { inspectMailSending } from "../../../scripts/mail-sending-readiness";

const workspace = "openship-mail-" + "a".repeat(32);
const another = "openship-mail-" + "b".repeat(32);
function inventory() {
  const list = vi.fn(async ({ offset }) => ({
    success: true,
    pagination: { total: 3, offset },
    data: offset ? [{ slug: another }] : [{ slug: workspace }, { slug: workspace + "-packs" }],
  }));
  const get = vi.fn().mockResolvedValue({ state: "active" });
  const keys = vi.fn().mockResolvedValue({ success: true, data: [], nextCursor: null });
  const client = { namespaces: { list }, mail: { tenants: { get }, keys: { list: keys } } };
  return { get, keys, run: () => inspectMailSending(client as unknown as Parameters<typeof inspectMailSending>[0]) };
}

it("looks for direct credentials on every page, skipping only unprovisioned tenants and non-mail namespaces", async () => {
  const { get, keys, run } = inventory();
  get.mockRejectedValueOnce(new OblienError("No tenant", 404, "mail_not_found"));
  keys.mockResolvedValueOnce({ success: true, data: [{ name: "private", sender: "device@example.test" }] });
  expect(await run()).toEqual({ provisioned: 1, unprovisioned: 1, direct: [another] });
  expect(keys).toHaveBeenCalledExactlyOnceWith(another, { limit: 1 });
  expect(get).toHaveBeenCalledTimes(2);
});

it("does not treat an unreadable credential list as empty", async () => {
  const { keys, run } = inventory();
  keys.mockRejectedValueOnce(new OblienError("Missing keys", 404, "mail_not_found"));
  await expect(run()).rejects.toThrow();
});
