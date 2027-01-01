import { expect, it } from "vitest";
import { formatBytes } from "./formatBytes";

it.each([
  [undefined, "0 B"], [null, "0 B"], [NaN, "0 B"], [Infinity, "0 B"], [-1, "0 B"],
  [1023, "1023 B"], [1536, "1.5 KB"], [1024 ** 2, "1.0 MB"],
  [1024 ** 3, "1.00 GB"], [1024 ** 4, "1.00 TB"],
] as const)("formats %s with the shared binary size convention", (value, label) => {
  expect(formatBytes(value)).toBe(label);
});

it("keeps fractional byte rates compact near zero and the KB boundary", () => {
  expect(formatBytes(139264 / 600)).toBe("232.1 B");
  expect(formatBytes(1 / 600)).toBe("<0.1 B");
  expect(formatBytes(1023.99)).toBe("1.0 KB");
});
