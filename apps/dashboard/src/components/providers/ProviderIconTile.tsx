import { Icon, type IconName } from "@repo/ui/icons";

/** Service marks used in account permissions, available services, and linked resources. */
export function ProviderIconTile({ icon }: { icon: IconName }) {
  return (
    <span
      aria-hidden="true"
      className="inline-flex size-8 shrink-0 items-center justify-center rounded-lg bg-orange-500/10 text-orange-500"
    >
      <Icon name={icon} className="size-4" />
    </span>
  );
}
