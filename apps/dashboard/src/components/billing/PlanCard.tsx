import type { ReactNode } from "react";
import Link from "next/link";
import { useI18n } from "@/components/i18n-provider";
import { Icon } from "@repo/ui/icons";
import { FeatureIllustration, type FeatureIllustrationName } from "@repo/ui/illustrations";

export function PlanCard({
  href,
  ariaLabel,
  illustration,
  kind,
  title,
  status,
  footer,
  children,
}: {
  href: string;
  ariaLabel?: string;
  illustration: FeatureIllustrationName;
  kind: string;
  title: string;
  status?: ReactNode;
  footer: ReactNode;
  children?: ReactNode;
}) {
  const { t } = useI18n();
  const className = "flex min-w-0 flex-col gap-5 rounded-2xl bg-card p-5";
  const content = (
    <>
      <div className="flex items-start gap-3">
        <FeatureIllustration name={illustration} className="illustration-color h-auto w-14" />
        <div className="min-w-0 flex-1 space-y-1">
          <p className="text-xs text-muted-foreground">{kind}</p>
          <h2 className="break-words text-lg font-medium">{title}</h2>
        </div>
        {status}
      </div>
      {children && <div className="flex-1 space-y-4">{children}</div>}
      <div className="mt-auto flex items-center justify-between gap-3 border-t border-border/50 pt-4 text-sm text-muted-foreground">
        <span>{footer}</span>
        <Icon name="arrow-right" className="size-4 shrink-0 rtl:rotate-180" />
      </div>
    </>
  );
  return (
    <Link
      href={href}
      aria-label={ariaLabel ?? `${title} · ${t.billing.hub.viewPlan}`}
      className={`${className} transition-colors hover:bg-muted/60 focus-visible:outline-2 focus-visible:outline-offset-4 focus-visible:outline-ring`}
    >
      {content}
    </Link>
  );
}
