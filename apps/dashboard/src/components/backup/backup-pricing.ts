import type { CloudBackupProvider } from "@repo/core";

// USD first paid tier, checked 2026-12-12. The deployment quote has no upload or
// direct restore rates, and covers only regions with build services.
// https://pricing.us-east-1.amazonaws.com/offers/v1.0/aws/{service}/current/{region}/index.json
// AmazonS3: Standard TimedStorage-ByteHrs, Requests-Tier1/2. AWSDataTransfer:
// DataTransfer-Out-Bytes to External (the corresponding S3 placeholder is zero).
type Rates = [gbMonth: number, writesPerMillion: number, readsPerMillion: number, internetGb: number];
const s3: Record<string, Rates> = {
  "us-east-1": [0.023, 5, 0.4, 0.09],
  "us-east-2": [0.023, 5, 0.4, 0.09],
  "us-west-1": [0.026, 5.5, 0.44, 0.09],
  "us-west-2": [0.023, 5, 0.4, 0.09],
  "af-south-1": [0.0274, 6, 0.4, 0.154],
  "ap-east-1": [0.025, 5, 0.4, 0.12],
  "ap-south-2": [0.025, 5, 0.4, 0.1093],
  "ap-southeast-3": [0.025, 5, 0.4, 0.132],
  "ap-southeast-5": [0.0225, 4.5, 0.36, 0.108],
  "ap-southeast-4": [0.025, 5.5, 0.44, 0.114],
  "ap-south-1": [0.025, 5, 0.4, 0.1093],
  "ap-southeast-6": [0.02625, 5.775, 0.462, 0.114],
  "ap-northeast-3": [0.025, 4.7, 0.37, 0.114],
  "ap-northeast-2": [0.025, 4.5, 0.35, 0.126],
  "ap-southeast-1": [0.025, 5, 0.4, 0.12],
  "ap-southeast-2": [0.025, 5.5, 0.44, 0.114],
  "ap-east-2": [0.0225, 4.23, 0.333, 0.1083],
  "ap-southeast-7": [0.0225, 4.5, 0.36, 0.108],
  "ap-northeast-1": [0.025, 4.7, 0.37, 0.114],
  "ca-central-1": [0.025, 5.5, 0.44, 0.09],
  "ca-west-1": [0.025, 5.5, 0.44, 0.09],
  "eu-central-1": [0.0245, 5.4, 0.43, 0.09],
  "eu-west-1": [0.023, 5, 0.4, 0.09],
  "eu-west-2": [0.024, 5.3, 0.42, 0.09],
  "eu-south-1": [0.024, 5.3, 0.4, 0.09],
  "eu-west-3": [0.024, 5.3, 0.42, 0.09],
  "eu-south-2": [0.023, 5.3, 0.4, 0.09],
  "eu-north-1": [0.023, 5, 0.4, 0.09],
  "eu-central-2": [0.02695, 5.4, 0.43, 0.09],
  "il-central-1": [0.025, 5.5, 0.44, 0.11],
  "mx-central-1": [0.02415, 5.25, 0.42, 0.09],
  "me-south-1": [0.025, 5.5, 0.44, 0.117],
  "me-central-1": [0.025, 5.5, 0.44, 0.11],
  "sa-east-1": [0.0405, 7, 0.56, 0.15],
};

export const backupPriceSources = {
  aws: "https://aws.amazon.com/s3/pricing/",
  cloudflare: "https://developers.cloudflare.com/r2/pricing/",
};

export interface BackupUsage {
  sizeGb: number;
  retained: number;
  backups: number;
  restores: number;
  freeTier: boolean;
}

const million = 1_000_000;

export function estimateBackupPrice(
  provider: CloudBackupProvider,
  region: string | undefined,
  { sizeGb, retained, backups, restores, freeTier }: BackupUsage,
  now = Date.now(),
) {
  // R2 PAYG subscriptions started before January 2027 keep the original
  // rate until March 15. Show both during the transition, never infer plan age.
  const r2 = provider === "cloudflare";
  const change = Date.UTC(2027, 0, 1);
  const rates: Rates | undefined = r2
    ? [now < change ? 0.015 : 0.0185, 4.5, 0.36, 0]
    : provider === "aws" && region && Object.hasOwn(s3, region) ? s3[region] : undefined;
  if (!rates) return null;

  const [storageRate, writeRate, readRate, transferRate] = rates;
  const stored = sizeGb * retained;
  const downloaded = sizeGb * restores;
  // Model one full archive and a small manifest per backup. See the S3
  // adapter's 16 MiB parts, plus multipart initiation and completion.
  const parts = Math.ceil(sizeGb * (r2 ? 1e9 : 2 ** 30) / (16 * 2 ** 20));
  const writes = backups * (parts + 3);
  const reads = restores * 2;
  const allowance = r2 && freeTier;
  const requestUnits = (count: number, included: number) =>
    r2 ? Math.max(0, Math.ceil(count / million) - (allowance ? included : 0)) : count / million;
  const storageUnits = r2 ? Math.max(0, Math.ceil(stored) - (allowance ? 10 : 0)) : stored;
  const transferUnits = Math.max(0, downloaded - (freeTier && !r2 ? 100 : 0));
  const lines = {
    storage: { quantity: stored, rate: storageRate, cost: storageUnits * storageRate },
    writes: { quantity: writes, rate: writeRate, cost: requestUnits(writes, 1) * writeRate },
    reads: { quantity: reads, rate: readRate, cost: requestUnits(reads, 10) * readRate },
    transfer: { quantity: downloaded, rate: transferRate, cost: transferUnits * transferRate },
  };
  const total = Object.values(lines).reduce((sum, line) => sum + line.cost, 0);
  const legacyTotal = r2 && now >= change && now < Date.UTC(2027, 2, 15)
    ? total - storageUnits * (storageRate - 0.015) : undefined;
  return { lines, total, legacyTotal };
}
