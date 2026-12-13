import { expect, it } from "vitest";
import { attachmentSendsPerRecipient } from "@repo/platform/engine/modules/managed-mail/attachment-usage";

const MiB = 1024 * 1024;
function cost(...sizes: number[]) {
  return attachmentSendsPerRecipient({ attachments: sizes.map(size => ({
    filename: "test.txt", contentType: "text/plain", content: Buffer.alloc(size).toString("base64"),
  })) });
}

it("rounds just once after combining decoded file sizes", () => {
  expect(cost()).toBe(0);
  expect(cost(1, 1)).toBe(1);
  expect(cost(MiB / 2)).toBe(5);
  expect(cost(MiB, 1)).toBe(11);
  expect(cost(2 * MiB, 2 * MiB, MiB)).toBe(50);
  expect(() => cost(2 * MiB + 1)).toThrow("2 MiB");
  expect(() => cost(2 * MiB, 2 * MiB, MiB + 1)).toThrow("5 MiB");
});
