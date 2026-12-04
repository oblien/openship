const palettes = [
  ["#d1ddba", "#4b6447"],
  ["#d6cdeb", "#665980"],
  ["#e8c9b5", "#8a5848"],
  ["#c2d9e1", "#486877"],
  ["#e7d6ac", "#80683b"],
] as const;

const shapes = [
  <path d="M8 24a8 8 0 0 1 8-8V8a8 8 0 0 1 8 8h8a8 8 0 0 1-8 8v8a8 8 0 0 1-8-8Z" />,
  <g fill="none" stroke="currentColor" strokeWidth="2.8"><circle cx="20" cy="20" r="12" /><circle cx="20" cy="20" r="7.5" /><circle cx="20" cy="20" r="3" /></g>,
  <path d="M7 9h11v11A11 11 0 0 1 7 9Zm15 0h11a11 11 0 0 1-11 11Zm-4 22H7a11 11 0 0 1 11-11Zm15 0H22V20a11 11 0 0 1 11 11Z" />,
  <path d="m20 6 6.5 7L20 20l-6.5-7ZM6 20l6.5-7 6.5 7-6.5 7Zm15 0 6.5-7 6.5 7-6.5 7Zm-1 0 6.5 7-6.5 7-6.5-7Z" />,
  <g fill="none" stroke="currentColor" strokeWidth="3"><path d="M8 29V19a12 12 0 0 1 24 0v10M13 29V19a7 7 0 0 1 14 0v10M18 29V19a2 2 0 0 1 4 0v10" /></g>,
];

export function MailboxAvatar({ address }: { address: string }) {
  let hash = 2166136261;
  for (const character of address.trim().toLowerCase()) {
    hash = Math.imul(hash ^ character.charCodeAt(0), 16777619);
  }
  const [backgroundColor, color] = palettes[(hash >>> 8) % palettes.length]!;
  return (
    <svg aria-hidden="true" focusable="false" viewBox="0 0 40 40" fill="currentColor"
      className="size-9 shrink-0 rounded-xl" style={{ backgroundColor, color }}>
      {shapes[(hash >>> 0) % shapes.length]}
    </svg>
  );
}
