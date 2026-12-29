import type { ReactNode } from "react";
import { FeatureIllustration, type FeatureIllustrationName } from "@repo/ui/illustrations";
import type { PricingFact } from "./plan-presentation";
import { Icon } from "@repo/ui/icons";

// Keep a lone offer at card width. Larger comparisons, including in the deploy
// modal, use balanced rows until there is room for four readable cards.
const CARD_COLUMNS: Record<number, string> = {
  1: "grid-cols-1 max-w-[26rem]",
  2: "grid-cols-1 @min-[34rem]/pricing:grid-cols-2",
  3: "grid-cols-1 @min-[34rem]/pricing:grid-cols-2 @min-[52rem]/pricing:grid-cols-3",
  4: "grid-cols-1 @min-[34rem]/pricing:grid-cols-2 @min-[70rem]/pricing:grid-cols-4",
};

export function PricingCardGrid({ count, children }: { count: number; children: ReactNode }) {
  return <div className={`grid gap-4 [&>article]:row-span-5 [&>article]:grid [&>article]:grid-rows-subgrid ${CARD_COLUMNS[Math.min(count, 4)] ?? ""}`}>{children}</div>;
}

export function PricingCardRow({ count, children }: { count: number; children: ReactNode }) {
  const wideRow = count === 3 ? "@min-[47rem]/pricing:[&>article]:flex-1" : "@min-[63rem]/pricing:[&>article]:flex-1";
  return (
    <div className={`flex flex-wrap gap-4 [&>article]:w-full @min-[32rem]/pricing:[&>article]:w-[calc(50%-0.5rem)] [&>article:only-child]:max-w-[26rem] ${wideRow}`}>
      {children}
    </div>
  );
}

/** Align the heading, description, price, action and facts across a comparison row.
 * Compact upgrade dialogs use the same cards in a wrapping flex row. */
export function PricingCard({
  id, name, illustration, popularLabel, selected, description, children,
}: {
  id?: string;
  name: string;
  illustration: FeatureIllustrationName;
  popularLabel?: string;
  selected?: boolean;
  description?: string;
  children: ReactNode;
}) {
  return (
    <article
      id={id}
      aria-label={name}
      aria-current={selected || undefined}
      className="flex min-w-0 scroll-mt-6 flex-col gap-5 rounded-2xl bg-card px-4 py-5 @min-[75rem]/pricing:px-5 text-foreground aria-[current=true]:ring-1 aria-[current=true]:ring-foreground/35"
    >
      <div className="@container/tier flex min-w-0 items-center gap-2">
        <FeatureIllustration name={illustration} className="illustration-color h-auto w-14 shrink-0" aria-hidden="true" />
        <div className="flex min-w-0 flex-1 flex-wrap items-center justify-between gap-x-2 gap-y-0.5">
          <h3 className="min-w-0 break-words text-xl font-medium tracking-tight @min-[16rem]/tier:text-2xl">
            {name}
          </h3>
          {popularLabel && (
            <span className="text-xs font-medium text-muted-foreground @min-[17rem]/tier:rounded-full @min-[17rem]/tier:bg-muted @min-[17rem]/tier:px-2.5 @min-[17rem]/tier:py-1 @min-[17rem]/tier:text-foreground">
              {popularLabel}
            </span>
          )}
        </div>
      </div>
      {description != null && <p className="text-pretty text-sm leading-relaxed text-muted-foreground">{description}</p>}
      {children}
    </article>
  );
}

export function PricingCharge({ amount, per, note, promotion }: {
  amount: string;
  per?: string | null;
  note: ReactNode;
  promotion?: ReactNode;
}) {
  return (
    <span className="@container/charge block">
      <span className="flex flex-wrap items-baseline gap-x-1.5 gap-y-1">
        <bdi data-plan-price="" className="text-4xl font-medium tracking-tight text-foreground @min-[16rem]/charge:text-5xl">{amount}</bdi>
        {per && <span className="text-sm text-muted-foreground">{per}</span>}
        {promotion}
      </span>
      <span className="mt-1.5 block text-xs leading-relaxed text-muted-foreground">{note}</span>
    </span>
  );
}

export function PricingFacts({ facts }: { facts: PricingFact[] }) {
  return (
    <dl className="space-y-3 text-sm">
      {facts.map(({ label, value, icon }) => (
        <div key={label} className="flex items-start justify-between gap-2">
          <dt className="flex min-w-min items-start gap-2 text-muted-foreground">
            {icon && <Icon name={icon} className="mt-0.5 size-4 shrink-0" aria-hidden="true" />}
            {label}
          </dt>
          <dd className="min-w-0 max-w-[60%] wrap-anywhere text-end font-medium tabular-nums text-foreground"><bdi>{value}</bdi></dd>
        </div>
      ))}
    </dl>
  );
}

export function PricingBenefit({ children }: { children: ReactNode }) {
  return (
    <p className="flex items-start gap-2 text-sm text-muted-foreground">
      <Icon name="check" className="mt-0.5 size-4 shrink-0 text-foreground" aria-hidden="true" />
      {children}
    </p>
  );
}
