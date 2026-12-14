import type { ComponentProps } from "react";
import { cn } from "@/lib/utils";

type RangeProps = Omit<ComponentProps<"input">, "type" | "min" | "max" | "value"> & {
  min: number;
  max: number;
  value: number;
};

export function RangeInput({ min, max, value, className, style, ...props }: RangeProps) {
  const fill = max > min ? Math.max(0, Math.min(100, ((value - min) / (max - min)) * 100)) : 0;
  return (
    <input
      {...props}
      type="range"
      min={min}
      max={max}
      value={value}
      className={cn(
        "h-1.5 w-full cursor-pointer appearance-none rounded-full bg-muted rtl:[--range-direction:to_left] focus-visible:outline-2 focus-visible:outline-offset-4 focus-visible:outline-ring disabled:cursor-wait [&::-webkit-slider-thumb]:size-3.5 [&::-webkit-slider-thumb]:appearance-none [&::-webkit-slider-thumb]:rounded-full [&::-webkit-slider-thumb]:bg-primary [&::-moz-range-thumb]:size-3.5 [&::-moz-range-thumb]:rounded-full [&::-moz-range-thumb]:border-0 [&::-moz-range-thumb]:bg-primary",
        className,
      )}
      style={{
        backgroundImage: `linear-gradient(var(--range-direction, to right), var(--color-primary) ${fill}%, transparent ${fill}%)`,
        ...style,
      }}
    />
  );
}
