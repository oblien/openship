import { AWS_REGIONS } from "@repo/core";
import { expect, it } from "vitest";
import { estimateBackupPrice } from "./backup-pricing";

const sample = { sizeGb: 5, retained: 7, backups: 30, restores: 21, freeTier: true };
const december = Date.UTC(2026, 11, 12);

it("quotes all selectable AWS regions without substituting rates for unknown ones", () => {
  for (const { id } of AWS_REGIONS) {
    const quote = estimateBackupPrice("aws", id, sample);
    expect(quote?.total, id).toBeGreaterThan(0);
  }
  expect(estimateBackupPrice("aws", undefined, sample)).toBeNull();
  expect(estimateBackupPrice("aws", "unknown", sample)).toBeNull();
  expect(estimateBackupPrice("aws", "constructor", sample)).toBeNull();
  expect(estimateBackupPrice("aws", "ap-southeast-6", sample)?.lines.storage.rate).toBe(0.02625);
});

it("uses S3 Standard, multipart operations, manifest reads and internet restores beyond the shared quota", () => {
  const quote = estimateBackupPrice("aws", "us-west-2", sample)!;
  expect(quote.lines.storage.quantity).toBe(35);
  expect(quote.lines.writes.quantity).toBe(30 * (320 + 3));
  expect(quote.lines.reads.quantity).toBe(42);
  expect(quote.lines.transfer.quantity).toBe(105);
  expect(quote.total).toBeCloseTo(35 * 0.023 + 9690 * 0.000005 + 42 * 0.0000004 + 5 * 0.09, 8);
  expect(estimateBackupPrice("aws", "us-west-2", { ...sample, freeTier: false })?.total)
    .toBeCloseTo(quote.total + 9);
});

it("rounds R2 storage and request classes separately and keeps internet restores free", () => {
  const usage = { ...sample, sizeGb: 0.25, retained: 41 };
  const quote = estimateBackupPrice("cloudflare", undefined, usage, december)!;
  expect(quote.total).toBe(0.015);
  expect(quote.lines.transfer.cost).toBe(0);
  const paid = estimateBackupPrice("cloudflare", undefined, { ...usage, freeTier: false }, december)!;
  expect(paid.total).toBeCloseTo(11 * 0.015 + 4.5 + 0.36);
  const frequent = estimateBackupPrice("cloudflare", undefined, { ...sample, sizeGb: 100, backups: 720 }, december)!;
  expect(frequent.lines.writes.cost).toBe(4 * 4.5);
});

it("shows the R2 subscription price range only during the announced transition", () => {
  const early = estimateBackupPrice("cloudflare", undefined, sample, december)!;
  const january = estimateBackupPrice("cloudflare", undefined, sample, Date.UTC(2027, 0, 1))!;
  const march = estimateBackupPrice("cloudflare", undefined, sample, Date.UTC(2027, 2, 15))!;
  expect(early.total).toBeCloseTo(25 * 0.015);
  expect(early.legacyTotal).toBeUndefined();
  expect(january.legacyTotal).toBeCloseTo(early.total);
  expect(january.total).toBeCloseTo(25 * 0.0185);
  expect(march.legacyTotal).toBeUndefined();
  expect(march.total).toBe(january.total);
});
