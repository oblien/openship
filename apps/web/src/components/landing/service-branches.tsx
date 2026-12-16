/** Align each end of the connector with the center of its grid column. */
export function ServiceBranches({ count = 3 }: { count?: number }) {
  const center = count * 100;
  return (
    <svg viewBox={`0 0 ${2 * center} 74`} preserveAspectRatio="none" aria-hidden="true">
      {Array.from({ length: count }, (_, index) => {
        const x = 200 * index + 100;
        const dx = 28 * Math.sign(x - center);
        return (
          <path
            key={x}
            d={
              x === center
                ? `M${x} 0V74`
                : `M${center} 0V10 Q${center} 37 ${center + dx} 37 H${x - dx} Q${x} 37 ${x} 64 V74`
            }
          />
        );
      })}
    </svg>
  );
}
