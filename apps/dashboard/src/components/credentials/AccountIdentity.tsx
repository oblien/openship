import type { Credential } from "@/lib/api/credentials";
import { interpolate, useI18n } from "@/components/i18n-provider";
import { ConnectionStatus } from "./ConnectionStatus";

function accountEmail(account: Credential) {
  const email = account.publicFields?.email?.trim();
  return email && email !== account.name ? email : undefined;
}

/** Shared by the deployment, DNS, compute and billing connection menus. */
export function accountOption(account: Credential) {
  return { value: account.id, label: account.name, description: accountEmail(account) };
}

function accountIdentifier(account: Credential) {
  const fields = account.publicFields;
  return (
    account.selector ||
    fields?.roleArn?.match(/^arn:[^:]+:iam::(\d{12}):role\//)?.[1] ||
    fields?.subscriptionId ||
    fields?.accountId ||
    fields?.projectId ||
    fields?.username
  );
}

export function AccountSummary({ account, compact }: { account: Credential; compact?: boolean }) {
  const email = accountEmail(account);
  const identifier = accountIdentifier(account);
  const details = email ? [email] : [];
  const cloudflareName = account.provider === "cloudflare" && account.publicFields?.accountName;
  if (cloudflareName && cloudflareName !== account.name && cloudflareName !== email)
    details.push(cloudflareName);
  if (identifier && identifier !== account.name && identifier !== email && !(compact && email)) {
    details.push(identifier);
  }
  if (!details.length) return null;
  return (
    <span className="flex min-w-0 flex-wrap gap-x-3 text-xs text-muted-foreground">
      {details.map((item) => (
        <bdi key={item} className="truncate" title={item}>
          {item}
        </bdi>
      ))}
    </span>
  );
}

export function AccountIdentity({ account, detail }: { account: Credential; detail?: boolean }) {
  return (
    <div className="space-y-1">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
        <p className="min-w-0 break-words text-sm font-semibold">{account.name}</p>
        <ConnectionStatus accounts={[account]} detail={detail} />
      </div>
      <AccountSummary account={account} />
    </div>
  );
}

export function AccountVerification({
  account,
  showDate = true,
  fallbackError,
  className = "mt-1",
}: {
  account: Credential;
  showDate?: boolean;
  fallbackError?: string;
  className?: string;
}) {
  const { t, locale } = useI18n();
  const verified = showDate && account.lastVerifiedAt;
  const error = account.status === "invalid" && (account.lastError || fallbackError);
  if (!verified && !error) return null;
  return (
    <div className={className}>
      {verified && (
        <p className="text-xs text-muted-foreground">
          {interpolate(t.settings.credentials.lastVerified, {
            date: new Date(verified).toLocaleString(locale, {
              dateStyle: "medium",
              timeStyle: "short",
            }),
          })}
        </p>
      )}
      {error && <p className="text-xs text-warning">{error}</p>}
    </div>
  );
}
