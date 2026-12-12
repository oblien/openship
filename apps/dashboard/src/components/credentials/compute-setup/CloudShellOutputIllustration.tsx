/** A sample terminal with the result line selected. No account data is rendered here. */
export function CloudShellOutputIllustration({ sample }: { sample: string }) {
  return (
    <svg
      aria-hidden="true"
      focusable="false"
      data-illustration="cloud-shell-output"
      className="pointer-events-none h-auto w-24 shrink-0 select-none sm:w-28"
      viewBox="0 0 112 76"
      fill="none"
    >
      <rect x="2" y="4" width="104" height="65" rx="9" fill="currentColor" opacity=".08" />
      <path d="M3 19h102" stroke="currentColor" opacity=".12" />
      <g fill="currentColor" opacity=".45">
        <circle cx="11" cy="12" r="1.6" />
        <circle cx="17" cy="12" r="1.6" />
        <circle cx="23" cy="12" r="1.6" />
      </g>
      <g stroke="currentColor" strokeWidth="2.3" strokeLinecap="round" opacity=".37">
        <path d="m11 27 3 2.5-3 2.5m9-2.5h32m5 0h14M11 38h21m5 0h24" />
      </g>
      <rect
        x="8"
        y="44"
        width="91"
        height="17"
        rx="4"
        fill="var(--illustration-accent)"
        opacity=".22"
      />
      <text
        x="12"
        y="55.5"
        direction="ltr"
        className="font-mono"
        fontSize="7.5"
        fill="currentColor"
      >
        {sample}
      </text>
      <path
        d="m87 54 12 6-5 2 2 5-3 1-2-5-4 3z"
        fill="var(--illustration-accent)"
        stroke="var(--illustration-surface)"
        strokeWidth="1.5"
        strokeLinejoin="round"
      />
    </svg>
  );
}
