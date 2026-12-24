import { cn } from "@/lib/utils";
import type sources from "./mail-icons.sources.json";

// Original PNGs from the shared png-icons collection, tinted with the current theme.
export function MailIcon({ name, className }: { name: keyof typeof sources; className?: string }) {
  const mask = `url('/icons/mail/${name}.png') center / contain no-repeat`;
  return (
    <span
      aria-hidden="true"
      className={cn("inline-block size-4 shrink-0 bg-current", className)}
      style={{ mask, WebkitMask: mask }}
    />
  );
}

export const AssistantIcon = ({ className }: { className?: string }) => (
  <svg
    aria-hidden="true"
    width="16"
    height="16"
    viewBox="0 0 16 16"
    fill="var(--icon-color)"
    fillOpacity="0.5"
    className={cn("shrink-0", className)}
  >
    <path
      fillRule="evenodd"
      d="M8 1a1.5 1.5 0 0 1 .75 2.8v.7H11a3 3 0 0 1 3 3v4a3 3 0 0 1-3 3H5a3 3 0 0 1-3-3v-4a3 3 0 0 1 3-3h2.25v-.7A1.5 1.5 0 0 1 8 1ZM5.75 8a1 1 0 0 0-1 1v1a1 1 0 0 0 2 0V9a1 1 0 0 0-1-1Zm4.5 0a1 1 0 0 0-1 1v1a1 1 0 0 0 2 0V9a1 1 0 0 0-1-1Z"
    />
  </svg>
);

// Match the sidebar SVGs' half-opacity currentColor in light mode.
const sidebarIconClass = "opacity-50 dark:text-iconDark dark:opacity-100";

export function ScheduledIcon({ className }: { className?: string }) {
  return <MailIcon name="scheduled" className={cn(sidebarIconClass, className)} />;
}

export function NewslettersIcon({ className }: { className?: string }) {
  return <MailIcon name="newsletters" className={cn(sidebarIconClass, className)} />;
}
