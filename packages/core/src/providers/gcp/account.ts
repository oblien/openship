export const GCP_ACCOUNT = {
  shortName: "Google Cloud",
  label: "Google Cloud",
  credential: "gcp-compute",
} as const;

export const GCP_COMPUTE = {
  ...GCP_ACCOUNT,
  pricingCalculator: {
    url: "https://cloud.google.com/products/calculator",
    label: "Google Cloud Pricing Calculator",
  },
  kind: "vm",
  inventoryScope: "region",
  resourceConsoleUrl: (bound: string) => {
    const match = /^projects\/([a-z0-9-]+)\/zones\/([a-z0-9-]+)\/instances\/([a-z0-9-]+)#\d+$/.exec(
      bound,
    );
    return match
      ? `https://console.cloud.google.com/compute/instancesDetail/zones/${match[2]}/instances/${match[3]}?project=${match[1]}`
      : undefined;
  },
  region: "us-central1",
  size: "e2-medium",
} as const;

export function isGoogleProjectId(value: unknown): value is string {
  return typeof value === "string" && /^[a-z][a-z0-9-]{4,28}[a-z0-9]$/.test(value);
}

export function isGoogleServiceAccountKey(value: unknown): value is {
  type: "service_account";
  client_email: string;
  private_key: string;
  project_id?: unknown;
} {
  if (!value || typeof value !== "object") return false;
  const key = value as Record<string, unknown>;
  return (
    key.type === "service_account" &&
    typeof key.private_key === "string" &&
    typeof key.client_email === "string" &&
    /^[^@\s]+@[^@\s]+\.gserviceaccount\.com$/.test(key.client_email)
  );
}
