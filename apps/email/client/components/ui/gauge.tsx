export const Gauge = ({
  value,
  size = 'small',
  showValue = true,
  color = 'text-[hsla(131,41%,46%,1)]',
  bgcolor = 'text-[#d1d1d1] dark:text-[#333]',
  max = 50,
}: {
  value: number;
  size: 'small' | 'medium' | 'large';
  showValue: boolean;
  color?: string;
  bgcolor?: string;
  max?: number;
}) => {
  const circumference = 2 * Math.PI * 53;
  const valueInCircumference = (value / max) * circumference;
  const strokeDasharray = `${circumference} ${circumference}`;
  const initialOffset = circumference;
  const strokeDashoffset = initialOffset - valueInCircumference;

  const sizes = {
    small: {
      width: '20',
      height: '20',
      textSize: 'text-[8px]',
    },
    medium: {
      width: '72',
      height: '72',
      textSize: 'text-lg',
    },
    large: {
      width: '144',
      height: '144',
      textSize: 'text-3xl',
    },
  };

  return (
    <span className="relative inline-flex shrink-0 items-center justify-center">
      <svg
        aria-hidden="true"
        fill="none"
        shapeRendering="crispEdges"
        height={sizes[size].height}
        width={sizes[size].width}
        viewBox="0 0 120 120"
        strokeWidth="2"
        className="-rotate-90 transform"
      >
        <circle
          className={`${bgcolor}`}
          strokeWidth="12"
          stroke="currentColor"
          fill="transparent"
          shapeRendering="geometricPrecision"
          r="53"
          cx="60"
          cy="60"
        />
        <circle
          className={`motion-safe:transition-[stroke-dashoffset] motion-safe:duration-500 ${color}`}
          strokeWidth="12"
          strokeDasharray={strokeDasharray}
          strokeDashoffset={strokeDashoffset}
          shapeRendering="geometricPrecision"
          strokeLinecap={value ? "round" : "butt"}
          stroke="currentColor"
          fill="transparent"
          r="53"
          cx="60"
          cy="60"
        />
      </svg>
      {showValue ? (
        <span className={`absolute text-gray-700 dark:text-gray-100 ${sizes[size].textSize}`}>{value}</span>
      ) : null}
    </span>
  );
};
