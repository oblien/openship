export function WebmailIllustration({ className }: { className: string }) {
  return (
    <svg aria-hidden="true" className={className} viewBox="0 0 260 180" fill="none">
      {/* Window stack */}
      <rect x="42" y="46" width="150" height="94" rx="14" fill="var(--th-sf-04)" />
      <rect
        x="34"
        y="34"
        width="150"
        height="94"
        rx="14"
        fill="var(--th-card-bg)"
        stroke="var(--th-bd-default)"
        strokeWidth="1"
      />

      {/* Chrome bar */}
      <rect x="34" y="34" width="150" height="24" rx="12" fill="var(--th-sf-05)" />
      <circle cx="49" cy="46" r="3.5" fill="#ef4444" fillOpacity="0.6" />
      <circle cx="60" cy="46" r="3.5" fill="#eab308" fillOpacity="0.6" />
      <circle cx="71" cy="46" r="3.5" fill="#22c55e" fillOpacity="0.6" />
      <rect x="86" y="42" width="86" height="8" rx="4" fill="var(--th-on-06)" />

      {/* Folder rail */}
      <rect x="42" y="66" width="34" height="54" rx="7" fill="var(--th-on-05)" />
      <rect x="48" y="73" width="22" height="4" rx="2" fill="var(--th-on-16)" />
      <rect x="48" y="83" width="16" height="3.5" rx="1.75" fill="var(--th-on-10)" />
      <rect x="48" y="92" width="19" height="3.5" rx="1.75" fill="var(--th-on-10)" />
      <rect x="48" y="101" width="14" height="3.5" rx="1.75" fill="var(--th-on-10)" />

      {/* Message list */}
      <rect x="84" y="66" width="90" height="16" rx="5" fill="var(--th-sf-05)" />
      <circle cx="93" cy="74" r="3" fill="var(--th-on-30)" />
      <rect x="102" y="70" width="46" height="3.5" rx="1.75" fill="var(--th-on-16)" />
      <rect x="102" y="77" width="62" height="3" rx="1.5" fill="var(--th-on-08)" />

      <rect x="84" y="86" width="90" height="16" rx="5" fill="var(--th-sf-04)" />
      <circle cx="93" cy="94" r="3" fill="var(--th-on-12)" />
      <rect x="102" y="90" width="38" height="3.5" rx="1.75" fill="var(--th-on-12)" />
      <rect x="102" y="97" width="56" height="3" rx="1.5" fill="var(--th-on-06)" />

      <rect x="84" y="106" width="90" height="14" rx="5" fill="var(--th-sf-04)" />
      <circle cx="93" cy="113" r="3" fill="var(--th-on-12)" />
      <rect x="102" y="111" width="44" height="3" rx="1.5" fill="var(--th-on-08)" />

      {/* Envelope badge */}
      <circle cx="184" cy="126" r="15" fill="var(--th-card-bg)" stroke="var(--th-bd-default)" strokeWidth="1" />
      <rect x="176" y="120" width="16" height="12" rx="2.5" fill="var(--th-on-10)" />
      <path d="M176.5 121.5l7.5 6 7.5-6" stroke="var(--th-on-30)" strokeWidth="1.5" fill="none" strokeLinecap="round" />

      {/* Dashed plus — the install affordance */}
      <circle cx="215" cy="72" r="21" fill="var(--th-on-05)" />
      <circle
        cx="215"
        cy="72"
        r="15"
        fill="var(--th-card-bg)"
        stroke="var(--th-on-20)"
        strokeWidth="2"
        strokeDasharray="4 3"
      />
      <path
        d="M215 65v14M208 72h14"
        stroke="var(--th-on-40)"
        strokeWidth="2"
        strokeLinecap="round"
      />
      <path d="M187 76 Q 193 74 196 72" stroke="var(--th-on-12)" strokeWidth="1.5" strokeDasharray="3 3" fill="none" />

      {/* Decorative */}
      <circle cx="18" cy="62" r="4" fill="var(--th-on-10)" />
      <circle cx="26" cy="138" r="6" fill="var(--th-on-08)" />
      <circle cx="238" cy="36" r="3" fill="var(--th-on-12)" />
      <circle cx="243" cy="128" r="5" fill="var(--th-on-06)" />
      <path d="M14 102l2-4 2 4-4-2 4 0-4 2z" fill="var(--th-on-16)" />
      <path d="M222 154l1.5-3 1.5 3-3-1.5 3 0-3 1.5z" fill="var(--th-on-12)" />
    </svg>
  );
}
