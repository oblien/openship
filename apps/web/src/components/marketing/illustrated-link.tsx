import { useCopy } from "@/i18n/use-copy";

import type { ReactNode } from "react";
import { Link } from "@/i18n/Link";
import { Icon } from "@repo/ui/icons";
import { FeatureIllustration, type FeatureIllustrationName } from "@repo/ui/illustrations";

export type IllustratedLinkProps = {
  href: string;
  illustration: FeatureIllustrationName;
  title: string;
  description: ReactNode;
  note?: ReactNode;
  heading?: "h2" | "h3";
  id?: string;
  tabIndex?: number;
};

/** One open illustrated row, shared by features, guides and help links. */
export function IllustratedLink({
  href,
  illustration,
  title,
  description,
  note,
  heading: Heading = "h3",
  id,
  tabIndex,
}: IllustratedLinkProps) {
  const copy = useCopy();

  return (
    <Link id={id} href={href} className="marketing-link" tabIndex={tabIndex}>
      <FeatureIllustration name={illustration} className="marketing-illustration" />
      <div className="marketing-link-copy">
        <Heading>{copy(title)}</Heading>
        <p>{copy(description)}</p>
        {note && <span>{copy(note)}</span>}
      </div>
      <Icon name="arrow-up-right" className="marketing-link-arrow" aria-hidden="true" />
    </Link>
  );
}
