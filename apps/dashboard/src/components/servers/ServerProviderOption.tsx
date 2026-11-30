import { Icon } from "@repo/ui/icons";
import { useI18n } from "@/components/i18n-provider";

export function ServerProviderOption({
  id,
  label,
  buying,
}: {
  id: string;
  label: string;
  buying: boolean;
}) {
  const { t } = useI18n();
  const isOblien = id === "oblien";
  return (
    <span className="flex min-w-0 flex-1 items-center gap-2">
      {isOblien ? (
        <svg
          aria-hidden="true"
          viewBox="0 0 400 400"
          className="size-7 shrink-0 rounded-md bg-black fill-white"
        >
          <path
            transform="translate(0,400) scale(0.1,-0.1)"
            d="M1270 3124 c-194 -51 -345 -204 -395 -399 -22 -88 -22 -1362 0 -1450 50 -197 203 -350 400 -400 88 -22 1362 -22 1450 0 197 50 350 203 400 400 13 50 15 163 15 725 0 562 -2 675 -15 725 -50 197 -203 350 -400 400 -86 22 -1371 21 -1455 -1z m1474 -218 c32 -16 76 -46 96 -66 20 -20 50 -64 66 -96 l29 -59 0 -685 0 -685 -26 -56 c-34 -72 -90 -128 -165 -165 l-59 -29 -685 0 -685 0 -59 29 c-75 37 -131 93 -165 165 l-26 56 -3 664 c-3 731 -4 720 59 814 36 55 102 104 174 129 46 16 104 17 720 15 l670 -2 59 -29z"
          />
        </svg>
      ) : (
        <Icon name="cloud" aria-hidden="true" className="size-7 shrink-0 text-muted-foreground" />
      )}
      <span className="truncate text-sm font-semibold text-foreground">{label}</span>
      {buying && isOblien && (
        <span className="shrink-0 rounded-md bg-warning-bg px-1.5 py-0.5 text-[11px] font-medium leading-4 text-warning">
          {t.servers.providerPicker.recommended}
        </span>
      )}
    </span>
  );
}
