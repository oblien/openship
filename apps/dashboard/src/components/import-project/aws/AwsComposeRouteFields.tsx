import type { AwsComposeOverride } from "@repo/core";
import { Input } from "@/components/ui/input";

export function AwsComposeRouteFields({
  value,
  change,
  destination,
}: {
  destination?: React.ReactNode;
  value: AwsComposeOverride;
  change: (changes: Partial<AwsComposeOverride>) => void;
}) {
  const field = "block min-w-0 space-y-1.5 text-sm";
  return (
    <div
      className={
        destination
          ? "grid gap-3 @min-[22rem]:grid-cols-2 @min-[41rem]:grid-cols-4"
          : "grid gap-3 @min-[27rem]:grid-cols-3"
      }
    >
      {destination}
      <label className={field}>
        <span>Container port</span>
        <Input
          variant="filled"
          dir="ltr"
          type="number"
          min={1}
          max={65535}
          value={value.port ?? ""}
          placeholder="8080"
          onChange={(event) => change({ port: Number(event.target.value) || undefined })}
        />
      </label>
      <label className={field}>
        <span>Public path</span>
        <Input
          variant="filled"
          dir="ltr"
          value={value.path}
          placeholder="/"
          maxLength={126}
          onChange={(event) => change({ path: event.target.value })}
        />
      </label>
      <label className={field}>
        <span>Health check path</span>
        <Input
          variant="filled"
          dir="ltr"
          value={value.healthPath ?? ""}
          placeholder="/"
          maxLength={126}
          onChange={(event) => change({ healthPath: event.target.value || undefined })}
        />
      </label>
    </div>
  );
}
