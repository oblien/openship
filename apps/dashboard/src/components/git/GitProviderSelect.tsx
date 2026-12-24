"use client";

import { AppLogo } from "@repo/ui/app-logo";
import { GITEA_PROVIDER } from "@repo/core";
import { Icon, type IconName } from "@repo/ui/icons";
import { useGit } from "@/context/GitContext";
import { useI18n } from "@/components/i18n-provider";
import { CustomSelect } from "@/components/ui/CustomSelect";
import { Tabs } from "@/components/ui/Tabs";

export function GitProviderSelect({ segmented = false }: { segmented?: boolean }) {
  const { connections, definition, selectProvider } = useGit();
  return (
    <GitProviderChoices
      providers={connections.map(({ definition, icon }) => ({
        id: definition.id,
        name: definition.name,
        icon,
      }))}
      value={definition.id}
      onChange={selectProvider}
      segmented={segmented}
      compact={segmented}
    />
  );
}

/** Settings selects a URL. Repository browsers select a live connection. */
export function GitProviderChoices({
  providers,
  value,
  onChange,
  segmented = false,
  compact = false,
  idPrefix,
}: {
  providers: readonly { id: string; name: string; icon: IconName }[];
  value: string;
  onChange(provider: string): void;
  segmented?: boolean;
  compact?: boolean;
  idPrefix?: string;
}) {
  const { t } = useI18n();
  if (providers.length < 2) return null;
  // The library and settings group workspace-hosted sources. A repository
  // picker still names the concrete adapter it will query.
  const markClass = compact
    ? "size-4 shrink-0 @max-[17rem]/git-providers:hidden"
    : "size-4 shrink-0";
  const options = providers.map(({ id, name, icon }) => {
    const hosted = segmented && id === GITEA_PROVIDER.id;
    return {
      value: id,
      label: hosted ? t.library.sidebar.selfHosted : name,
      icon: hosted
        ? <Icon name="server" aria-hidden="true" className={markClass} />
        : <AppLogo appId={id} icon={icon} className={markClass} />,
    };
  });

  if (segmented)
    return (
      <Tabs
        tabs={options.map(({ value: key, label, icon }) => ({ key, label, leading: icon }))}
        value={value}
        onChange={onChange}
        idPrefix={idPrefix}
        ariaLabel={t.library.sidebar.connection}
        variant="pills"
        size={compact ? "sm" : "md"}
        fullWidth={compact}
        centered={compact}
        className={`${compact ? "@container/git-providers w-full" : "w-fit"} max-w-full rounded-2xl bg-muted/45 p-1`}
      />
    );

  return (
    <CustomSelect
      aria-label={t.library.sidebar.connection}
      value={value}
      onChange={onChange}
      options={options}
      variant="filled"
      className="mb-3"
      triggerClassName="bg-muted/60 font-medium hover:bg-muted"
    />
  );
}
