import { expect, it } from "vitest";
import { formatBytes } from "./formatBytes";

it.each([
  [undefined, "0 B"], [null, "0 B"], [NaN, "0 B"], [Infinity, "0 B"], [-1, "0 B"],
  [1023, "1023 B"], [1536, "1.5 KB"], [1024 ** 2, "1.0 MB"],
  [1024 ** 3, "1.00 GB"], [1024 ** 4, "1.00 TB"],
] as const)("formats %s with the shared binary size convention", (value, label) => {
  expect(formatBytes(value)).toBe(label);
});
