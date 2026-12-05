import { Icon as UiIcon } from "@repo/ui/icons";
import { useI18n } from "@/components/i18n-provider";

export function ScaleLoading() {
  const { t } = useI18n();
  return (
    <div
      className="flex h-full min-h-0 items-center justify-center text-muted-foreground"
      role="status"
    >
      <div className="flex flex-col items-center gap-3">
        <UiIcon name="network" className="size-7" />
        <span className="text-sm">{t.scale.preparingWorkspace}</span>
      </div>
    </div>
  );
}
