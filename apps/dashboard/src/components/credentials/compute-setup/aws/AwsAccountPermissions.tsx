import { AWS_ADMINISTRATOR_POLICY_ARN, type CredentialProvider } from "@repo/core";
import { Icon } from "@repo/ui/icons";
import { useI18n } from "@/components/i18n-provider";
import { Button } from "@/components/ui/button";
import { DisclosureSummary } from "@/components/ui/DisclosureSummary";
import { CloudShellCommand, useCloudShellCopy } from "../CloudShellCommand";
import { awsManualPolicy, awsRoleCommand, awsCloudShellUrl } from "../cloud-shell";

export function AwsAccountPermissions({
  trust,
  fields,
}: {
  trust: CredentialProvider["awsTrust"];
  fields: Readonly<Record<string, string>>;
}) {
  const { t } = useI18n();
  const copy = t.servers.compute.setup;
  const administrator = fields.administratorAccess === "on";
  const policy = awsManualPolicy(fields.roleArn, fields);
  const command = policy ? awsRoleCommand(trust, fields, fields.roleArn) : undefined;
  const shellCopy = useCloudShellCopy(command);
  const policyCopy = useCloudShellCopy(policy);
  if (!policy) return null;
  return (
    <div className="space-y-3">
      {command && (
        <>
          <p className="text-sm text-muted-foreground">{copy.updatePermissions}</p>
          <CloudShellCommand
            command={command}
            copied={shellCopy.copyState === "copied"}
            onCopy={shellCopy.copyCommand}
          />
          {shellCopy.copyState === "failed" && (
            <p role="alert" className="text-xs">
              {copy.copyManually}
            </p>
          )}
          <Button asChild size="sm" variant="secondary">
            <a href={awsCloudShellUrl} target="_blank" rel="noopener noreferrer">
              {copy.openShell}
              <Icon name="arrow-up-right" aria-hidden />
            </a>
          </Button>
        </>
      )}
      <details open={!command || undefined}>
        <DisclosureSummary className="w-fit text-sm text-muted-foreground">
          {copy.manualPolicy}
        </DisclosureSummary>
        <div className="mt-2 space-y-2">
          <p className="text-sm text-muted-foreground">
            {administrator ? copy.attachAdministrator : copy.applyLimitedPolicy}
          </p>
          {administrator ? (
            <code className="break-all text-xs">{AWS_ADMINISTRATOR_POLICY_ARN}</code>
          ) : (
            <CloudShellCommand
              language="JSON"
              command={policy}
              copied={policyCopy.copyState === "copied"}
              onCopy={policyCopy.copyCommand}
            />
          )}
        </div>
      </details>
    </div>
  );
}
