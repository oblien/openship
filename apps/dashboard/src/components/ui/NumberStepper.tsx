import { useI18n, interpolate } from "@/components/i18n-provider";
import { Icon } from "@repo/ui/icons";
import { Button } from "./button";
import { Input } from "./input";

type Props = {
  id: string;
  label: string;
  value: string;
  min: number;
  max: number;
  step?: number;
  stepFrom?: number;
  disabled?: boolean;
  errorId?: string;
  onChange: (value: string) => void;
  onBlur?: () => void;
};

export function NumberStepper({
  id,
  label,
  value,
  min,
  max,
  step = 1,
  stepFrom = Number(value),
  disabled,
  errorId,
  onChange,
  onBlur,
}: Props) {
  const { t } = useI18n();
  const buttonClasses = "size-8 shrink-0 rounded-lg";
  return (
    <div className="flex items-center rounded-xl bg-background p-1">
      <Button
        type="button"
        variant="ghost"
        size="icon"
        className={buttonClasses}
        aria-label={interpolate(t.scale.decrease, { name: label.toLowerCase() })}
        disabled={disabled || stepFrom <= min}
        onClick={() => onChange(String(Math.max(min, Math.min(max, Math.ceil(stepFrom) - step))))}
      >
        <Icon name="minus" />
      </Button>
      <Input
        id={id}
        type="number"
        variant="filled"
        min={min}
        max={max}
        step={step}
        value={value}
        disabled={disabled}
        aria-invalid={!!errorId}
        aria-describedby={errorId}
        className="h-8 min-w-0 flex-1 [appearance:textfield] bg-transparent px-1 text-center tabular-nums focus:bg-transparent [&::-webkit-inner-spin-button]:appearance-none [&::-webkit-outer-spin-button]:appearance-none"
        onChange={(event) => onChange(event.target.value)}
        onBlur={onBlur}
      />
      <Button
        type="button"
        variant="ghost"
        size="icon"
        className={buttonClasses}
        aria-label={interpolate(t.scale.increase, { name: label.toLowerCase() })}
        disabled={disabled || stepFrom >= max}
        onClick={() => onChange(String(Math.min(max, Math.max(min, Math.floor(stepFrom) + step))))}
      >
        <Icon name="plus" />
      </Button>
    </div>
  );
}
