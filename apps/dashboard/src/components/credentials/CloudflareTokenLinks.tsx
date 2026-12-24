import { CLOUDFLARE_TOKEN_SETTINGS, cloudflareAccountTokensUrl } from "@repo/core";
import { Icon } from "@repo/ui/icons";
import { useI18n } from "@/components/i18n-provider";
import { Button } from "@/components/ui/button";

export function CloudflareTokenLinks({ accountId, showUserTokens = true }: {
  accountId?: string;
  showUserTokens?: boolean;
}) {
  const { t } = useI18n();
  const copy = t.autoDns.zonePicker;
  return (
    <>
      <Button asChild size="sm">
        <a href={cloudflareAccountTokensUrl(accountId)} target="_blank" rel="noopener noreferrer">
          {copy.accountTokens}
          <Icon name="arrow-up-right" aria-hidden className="size-4" />
        </a>
      </Button>
      {showUserTokens && (
        <Button asChild variant="ghost" size="sm">
          <a href={CLOUDFLARE_TOKEN_SETTINGS.user} target="_blank" rel="noopener noreferrer">
            {copy.userTokens}
            <Icon name="arrow-up-right" aria-hidden className="size-4" />
          </a>
        </Button>
      )}
    </>
  );
}
