export const OBLIEN_ACCOUNT = { label: "Oblien", credential: "oblien" } as const;

export const oblienVmConsoleUrl = (vmId: string) =>
  "https://oblien.com/dashboard/vms/" + encodeURIComponent(vmId);
