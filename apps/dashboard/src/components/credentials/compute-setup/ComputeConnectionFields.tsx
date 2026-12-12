import { useId, type ReactNode } from "react";
import { createPortal } from "react-dom";
import type { ComputeProvider, CredentialField, CredentialProvider } from "@repo/core";
import { useI18n } from "@/components/i18n-provider";
import { DisclosureSummary } from "@/components/ui/DisclosureSummary";
import { Tabs } from "@/components/ui/Tabs";
import { CloudAccountSetup } from "./CloudAccountSetup";
import { AwsAccountPermissions } from "./aws/AwsAccountPermissions";
import type { ConnectionShell } from "./cloud-shell";

export type ComputeEntryMethod = "shell" | "result" | "manual";

/** The same credential fields and submit handler are used for shell imports and manual entry. */
export function ComputeConnectionFields({
  provider,
  shell,
  schema,
  fields: values,
  permissionEditor,
  method,
  onMethod,
  onOutputChange,
  disabled,
  shellActions,
  methodTabsContainer,
  renderField,
}: {
  provider: ComputeProvider;
  shell?: ConnectionShell;
  schema: CredentialProvider;
  fields: Readonly<Record<string, string>>;
  permissionEditor: ReactNode;
  method: ComputeEntryMethod;
  onMethod: (method: ComputeEntryMethod) => void;
  onOutputChange: (values: Record<string, string> | undefined) => void;
  disabled: boolean;
  shellActions?: ReactNode;
  methodTabsContainer?: HTMLElement | null;
  renderField: (field: CredentialField, hideHelp?: boolean) => ReactNode;
}) {
  const { t } = useI18n();
  const copy = t.servers.compute.setup;
  const id = useId();
  const hasMethods = Boolean(shell);
  const showSetup = shell && method !== "manual";
  const activeMethod = method === "manual" ? "manual" : "shell";
  const manual = method === "manual" || !hasMethods;
  const manualKeys =
    provider === "aws" ? schema.fields.filter((field) => field.type === "secret") : [];
  const advanced = schema.fields.filter(
    (field) => !field.required && !field.permission && !manualKeys.includes(field),
  );
  const fields = schema.fields
    .filter((field) => field.required)
    .map((field) =>
      renderField(field, Boolean(schema.awsTrust && !manual && field.key === "roleArn")),
    );
  const methodTabs = (
    <Tabs<"shell" | "manual">
      idPrefix={id}
      ariaLabel={t.servers.compute.account}
      size="sm"
      variant="pills"
      value={activeMethod}
      onChange={(next) => {
        if (next !== activeMethod) onMethod(next);
      }}
      tabs={[
        { key: "shell", label: "Cloud Shell", icon: "terminal" },
        { key: "manual", label: copy.manual, icon: "key" },
      ]}
    />
  );
  return (
    <fieldset disabled={disabled} className="min-w-0 space-y-4">
      {hasMethods &&
        (methodTabsContainer === undefined
          ? methodTabs
          : methodTabsContainer &&
            createPortal(
              <fieldset disabled={disabled} className="min-w-0">
                {methodTabs}
              </fieldset>,
              methodTabsContainer,
            ))}
      <div
        role={hasMethods ? "tabpanel" : undefined}
        id={hasMethods ? `${id}-panel-${activeMethod}` : undefined}
        aria-labelledby={hasMethods ? `${id}-tab-${activeMethod}` : undefined}
        className="min-w-0 space-y-4"
      >
        {method !== "result" && permissionEditor}
        {showSetup && (
          <CloudAccountSetup
            shell={shell}
            fields={values}
            disabled={disabled}
            showResult={method === "result"}
            actions={shellActions}
            onShowResult={() => onMethod("result")}
            onOutputChange={onOutputChange}
          >
            {!shell.parse && fields}
          </CloudAccountSetup>
        )}
        {!showSetup && fields}
        {manual && provider === "aws" && values.roleArn && (
          <AwsAccountPermissions trust={undefined} fields={values} />
        )}
      </div>
      {manual && manualKeys.length > 0 && (
        <fieldset className="space-y-3">
          <legend className="mb-2 text-sm font-medium">{copy.credentials}</legend>
          {manualKeys.map((field) => renderField(field))}
        </fieldset>
      )}
      {(manual || method === "result") && advanced.length > 0 && (
        <details className="border-t border-border/50 pt-3 text-sm text-muted-foreground open:space-y-2">
          <DisclosureSummary>{t.servers.form.advanced}</DisclosureSummary>
          <div className="space-y-4">{advanced.map((field) => renderField(field))}</div>
        </details>
      )}
    </fieldset>
  );
}
