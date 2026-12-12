// @vitest-environment happy-dom
import { expect, it, vi } from "vitest";
import { submitComputeRequest } from "./submit-compute-request";

it("retains a legacy in-flight request while another VM is requested and retries a lost reply in the same workspace", async () => {
  const config = {
    credentialId: "a",
    name: "first",
    region: "eu-west-1",
    size: "t3.small",
    diskGiB: 30,
  };
  const previousId = crypto.randomUUID();
  sessionStorage.setItem(
    "openship:compute-request:owner",
    JSON.stringify({ fingerprint: JSON.stringify(config), id: previousId }),
  );
  const lost = vi.fn(async (_id: string) => {
    throw new Error("Lost reply");
  });
  await expect(submitComputeRequest("owner", { ...config, name: "second" }, lost)).rejects.toThrow(
    "Lost reply",
  );
  await expect(submitComputeRequest("owner", config, lost)).rejects.toThrow("Lost reply");
  expect(lost.mock.calls[1][0]).toBe(previousId);
  const acknowledge = async (id: string) => id;
  expect(await submitComputeRequest("another workspace", config, acknowledge)).not.toBe(previousId);
  expect(await submitComputeRequest("owner", { ...config, name: "second" }, acknowledge)).toBe(
    lost.mock.calls[0][0],
  );
  expect(await submitComputeRequest("owner", config, acknowledge)).toBe(previousId);
  expect(await submitComputeRequest("owner", config, acknowledge)).not.toBe(previousId);
});
