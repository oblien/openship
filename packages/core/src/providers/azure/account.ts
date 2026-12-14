export const AZURE_ACCOUNT = {
  shortName: "Azure",
  label: "Microsoft Azure",
  credential: "azure-compute",
} as const;

export const AZURE_COMPUTE = {
  ...AZURE_ACCOUNT,
  kind: "vm",
  supportsDeallocation: true,
  inventoryScope: "resource-group",
  resourceConsoleUrl: (id: string) =>
    id.startsWith("/subscriptions/")
      ? "https://portal.azure.com/#resource" + id.split("/").map(encodeURIComponent).join("/")
      : undefined,
  region: "eastus",
  size: "Standard_B2s",
} as const;

export function isAzureAccountId(value: unknown): value is string {
  return typeof value === "string" && /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(value);
}

export function isAzureResourceGroupName(value: unknown): value is string {
  return (
    typeof value === "string" && /^[a-zA-Z0-9_().-]{1,90}$/.test(value) && !value.endsWith(".")
  );
}
