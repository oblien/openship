import type { Dictionary } from "@/i18n";
import type { PlatformImportService, PlatformMigrationReview } from "@repo/contracts";

export type ImportChoice = PlatformMigrationReview["services"][number] & { selected: boolean };
export type ImportStep = "connect" | "services" | "review";

export function missingImportVariables(
  service: PlatformImportService,
  choice: ImportChoice,
): string[] {
  return service.variables
    .filter((variable) => variable.required && !choice.env?.[variable.key])
    .map((variable) => variable.key);
}

export function importDataLabel(
  service: PlatformImportService,
  choice: ImportChoice,
  copy: Dictionary["migration"]["platform"]["data"],
): string {
  if (choice.data === "external") return copy.keepExternalDatabase;
  if (service.kind !== "database" && !service.volumes.length)
    return service.repository ? copy.deploySource : copy.deployImage;
  if (choice.data === "empty") return copy.emptyStorage;
  return service.kind === "database" ? copy.copyDatabase : copy.copyFiles;
}

export const PLATFORM_IMPORT_HELP = {
  railway: {
    name: "Railway",
    tokenUrl: "https://railway.com/account/tokens",
    docsUrl: "https://docs.railway.com/integrations/api",
  },
  vercel: {
    name: "Vercel",
    tokenUrl: "https://vercel.com/account/tokens",
    docsUrl: "https://vercel.com/docs/rest-api",
  },
} as const;
