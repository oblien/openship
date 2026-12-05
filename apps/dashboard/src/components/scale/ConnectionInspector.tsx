"use client";

import { Icon as UiIcon } from "@repo/ui/icons";
import { useI18n } from "@/components/i18n-provider";

import { memo } from "react";
import { Button } from "@/components/ui/button";
import { NumberField, Section, SelectField, TextField, ToggleField } from "./InspectorFields";
import {
  CONNECTION_PROTOCOLS,
  DATABASE_ENGINES,
  connectionProtocols,
  getConnectionSettings,
  isDatabaseResource,
  type ConnectionOptions,
  type ConnectionProtocol,
  type ScaleConnection,
  type ScaleDraft,
} from "./topology";

interface ConnectionInspectorProps {
  draft: ScaleDraft;
  connection: ScaleConnection;
  onUpdate: (id: string, options: ConnectionOptions) => void;
  onRemove: (ids: string[]) => void;
  onClose: () => void;
  onMinimize: () => void;
}

export default memo(function ConnectionInspector({
  draft,
  connection,
  onUpdate,
  onRemove,
  onClose,
  onMinimize,
}: ConnectionInspectorProps) {
  const { t } = useI18n();
  const source = draft.nodes.find((node) => node.id === connection.source);
  const target = draft.nodes.find((node) => node.id === connection.target);
  if (!source || !target) return null;
  const settings = getConnectionSettings(draft, target, connection);
  const update = (options: ConnectionOptions) => onUpdate(connection.id, options);
  return (
    <aside
      className="flex h-full min-h-0 min-w-0 flex-col overflow-hidden"
      aria-label={t.scale.connectionConfiguration}
    >
      <div className="flex shrink-0 items-center gap-3 border-b border-border/50 p-5">
        <div className="flex size-10 shrink-0 items-center justify-center rounded-xl bg-muted/60 text-muted-foreground">
          <UiIcon name="git-branch" className="size-5" />
        </div>
        <div className="min-w-0 flex-1">
          <h2 className="truncate text-sm font-medium text-foreground">
            {settings.label || t.scale.connection}
          </h2>
          <p className="mt-1 truncate text-xs text-muted-foreground">
            {settings.enabled ? "" : t.scale.disabledPrefix}
            {isDatabaseResource(target)
              ? `${DATABASE_ENGINES[target.kind]}${settings.protocol === "tls" ? " (TLS)" : ""}`
              : CONNECTION_PROTOCOLS[settings.protocol]}{" "}
            · {settings.port}
          </p>
        </div>
        <div className="flex shrink-0 items-center">
          <Button
            variant="ghost"
            size="icon"
            onClick={onMinimize}
            aria-label={t.scale.minimizeInspector}
            title={t.scale.minimizePanel}
          >
            <UiIcon name="chevron-up" />
          </Button>
          <Button
            variant="ghost"
            size="icon"
            onClick={onClose}
            aria-label={t.scale.closeInspector}
            title={t.scale.closePanel}
          >
            <UiIcon name="close" />
          </Button>
        </div>
      </div>
      <div className="min-h-0 flex-1 space-y-6 overflow-y-auto overscroll-contain p-5">
        <Section title={t.scale.connectedNodes}>
          <dl className="space-y-3 text-sm">
            {[
              [t.scale.source, source.name],
              [t.scale.destination, target.name],
            ].map(([label, name]) => (
              <div key={label} className="flex items-start justify-between gap-4">
                <dt className="shrink-0 text-muted-foreground">{label}</dt>
                <dd className="min-w-0 break-words text-end text-foreground/80">{name}</dd>
              </div>
            ))}
          </dl>
        </Section>
        <Section title={t.scale.connectionSettings}>
          <TextField
            label={t.scale.connectionName}
            value={settings.label}
            required={false}
            placeholder={t.scale.optionalLabel}
            onChange={(label) => update({ label })}
          />
          <SelectField
            label={t.scale.protocol}
            value={settings.protocol}
            options={connectionProtocols(target).map((value) => ({
              value,
              label: CONNECTION_PROTOCOLS[value],
            }))}
            onChange={(protocol) => update({ protocol: protocol as ConnectionProtocol })}
          />
          <NumberField
            label={t.scale.destinationPort}
            value={settings.port}
            min={1}
            max={65535}
            onChange={(port) => update({ port })}
          />
          <ToggleField
            label={t.scale.enableConnection}
            description={t.scale.enableConnectionDescription}
            checked={settings.enabled}
            onChange={(enabled) => update({ enabled })}
          />
        </Section>
        <div className="border-t border-border/50 pt-5">
          <Button
            variant="ghost"
            className="w-full justify-start text-muted-foreground hover:text-danger"
            onClick={() => onRemove([connection.id])}
          >
            <UiIcon name="unplug" />
            {t.scale.removeConnection}
          </Button>
        </div>
      </div>
    </aside>
  );
});
