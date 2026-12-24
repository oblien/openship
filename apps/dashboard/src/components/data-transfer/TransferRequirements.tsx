"use client";

import { Icon as UiIcon } from "@repo/ui/icons";
import { BlurIp } from "@/components/BlurIp";
import { useI18n } from "@/components/i18n-provider";
import type { TransferManifest } from "@/lib/api/data-transfer";

/** Show the runtime dependencies from the downloaded archive, not an earlier preview. */
export function TransferRequirements({ manifest }: { manifest?: TransferManifest }) {
  const { t } = useI18n();
  const d = t.dataTransfer;
  const servers = manifest?.servers ?? [];
  const accounts = manifest?.cloudAccounts ?? [];
  const localProjects = (manifest?.projects ?? []).filter(
    (project) => !project.serverId && !project.workspaceId,
  );

  return (
    <div className="space-y-3 rounded-xl bg-muted/40 p-4">
      <div className="flex items-start gap-2.5">
        <UiIcon name="server" className="mt-0.5 size-4 shrink-0 text-primary" />
        <div>
          <h4 className="text-sm font-medium text-foreground">{d.requiredOnDestination}</h4>
          <p className="mt-1 text-xs leading-relaxed text-muted-foreground">
            {d.requirementsIntro}
          </p>
        </div>
      </div>
      {(servers.length > 0 || accounts.length > 0 || localProjects.length > 0) && (
        <ul className="divide-y divide-border/50">
          {servers.map((server) => (
            <li key={server.id} className="flex items-start gap-3 py-3">
              <UiIcon name="server" className="mt-0.5 size-4 shrink-0 text-primary" />
              <div className="min-w-0">
                <p className="text-sm font-medium text-foreground">{server.name}</p>
                <p className="mt-0.5 break-all text-xs text-muted-foreground">
                  {server.isLocal ? (
                    d.sourceControlPlaneHost
                  ) : (
                    <BlurIp>
                      {server.host}
                      {server.port !== 22 ? `:${server.port}` : ""}
                    </BlurIp>
                  )}
                  {server.jumpHost && (
                    <>
                      {" "}
                      · {d.jumpHostBefore && <>{d.jumpHostBefore} </>}
                      <BlurIp>{server.jumpHost}</BlurIp>
                      {d.jumpHostAfter && <> {d.jumpHostAfter}</>}
                    </>
                  )}
                </p>
              </div>
            </li>
          ))}
          {localProjects.length > 0 && !servers.some((server) => server.isLocal) && (
            <li className="flex items-start gap-3 py-3">
              <UiIcon name="server" className="mt-0.5 size-4 shrink-0 text-primary" />
              <div>
                <p className="text-sm font-medium text-foreground">{d.sourceControlPlaneHost}</p>
                <p className="mt-0.5 text-xs leading-relaxed text-muted-foreground">
                  {d.addSourceHost}
                </p>
              </div>
            </li>
          )}
          {accounts.map((account) => (
            <li key={account.organizationId} className="flex items-start gap-3 py-3">
              <UiIcon name="cloud" className="mt-0.5 size-4 shrink-0 text-primary" />
              <div className="min-w-0">
                <p className="text-sm font-medium text-foreground">{d.cloudAccount}</p>
                <p className="mt-0.5 break-all text-xs text-muted-foreground">
                  {account.email ? <BlurIp>{account.email}</BlurIp> : d.reconnectSourceAccount}
                </p>
                {!account.email && (
                  <p className="mt-1 break-all text-xs text-muted-foreground">
                    {d.workspaces}:{" "}
                    {(manifest?.projects ?? [])
                      .filter(
                        (project) =>
                          project.organizationId === account.organizationId && project.workspaceId,
                      )
                      .map((project) => project.workspaceId)
                      .filter((id, index, ids) => ids.indexOf(id) === index)
                      .join(", ")}
                  </p>
                )}
              </div>
            </li>
          ))}
        </ul>
      )}
      <p className="text-xs leading-relaxed text-muted-foreground">{d.requirementsFooter}</p>
    </div>
  );
}
