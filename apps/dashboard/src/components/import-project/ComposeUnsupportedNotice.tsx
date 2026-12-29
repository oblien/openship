"use client";

/**
 * The API reports the Compose keys it does not apply (`user`, `cap_add`,
 * `secrets`, `profiles`, ...) with every scan, but no screen displayed them. A
 * file asking for those options deployed without them, and the wizard looked
 * the same as for a file that never asked.
 *
 * Grouped by service because that is how the operator reads the Compose file.
 * Service names keep their exact spelling (no uppercase label styling): they
 * are identifiers. The reasons come from the API parser and are untranslated,
 * like the items in `<ConfigDiagnostics />`.
 */
import React from "react";
import WarningCallout from "@/components/shared/WarningCallout";
import { useOptionalDeployment } from "@/context/DeploymentContext";
import { useI18n } from "@/components/i18n-provider";

export const ComposeUnsupportedNotice: React.FC = () => {
  const deployment = useOptionalDeployment();
  const { t } = useI18n();

  const unsupported = deployment?.config?.unsupportedCompose ?? [];
  if (unsupported.length === 0) return null;

  // Keep the file's service order; a Map preserves first insertion.
  const byService = new Map<string, string[]>();
  for (const { service, reason } of unsupported) {
    byService.set(service, [...(byService.get(service) ?? []), reason]);
  }

  const copy = t.importProject.composeUnsupported;

  return (
    <WarningCallout icon={"file-warning"} title={copy.title} description={copy.description}>
      <div className="mt-3 space-y-3">
        {[...byService].map(([service, reasons]) => (
          <div key={service} className="rounded-xl border border-border/50 bg-background/40 p-3">
            <p className="break-words font-mono text-[12px] font-semibold text-foreground">
              {service}
            </p>
            <ul className="mt-1.5 list-disc space-y-1 ps-5">
              {reasons.map((reason, i) => (
                <li
                  // Two keys on one service can share a reason, so the index is
                  // part of the key.
                  key={`${i}-${reason}`}
                  className="break-words text-[12px] leading-relaxed text-muted-foreground"
                >
                  {reason}
                </li>
              ))}
            </ul>
          </div>
        ))}
      </div>
    </WarningCallout>
  );
};

export default ComposeUnsupportedNotice;
