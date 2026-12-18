import { useQueryClient } from "@tanstack/react-query";
import {
  AlertCircle,
  Check,
  ChevronLeft,
  ChevronRight,
  Clock,
  FileText,
  Pause,
  Send,
  X,
} from "lucide-react";
import type { inferRouterOutputs } from "@trpc/server";
import type { AppRouter } from "@zero/server/trpc";
import { useTRPC } from "@/providers/query-provider";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";

type Routes = inferRouterOutputs<AppRouter>["newsletters"];
export type Overview = Routes["overview"];
export type Campaign = Routes["campaign"];
export type Audience = Overview["lists"][number];
export type Review = { revision: number; audience: Audience };
export const field =
  "h-10 w-full min-w-0 rounded-xl border border-border/70 bg-transparent px-3 text-[13px] font-normal outline-none transition placeholder:text-muted-foreground/75 focus:border-foreground/40 focus:ring-2 focus:ring-foreground/5";
export const muted = "text-[13px] leading-5 text-muted-foreground";
export const format = (n: number) => n.toLocaleString();
export const dateText = (n: number) =>
  new Date(n).toLocaleDateString(undefined, { day: "numeric", month: "short", year: "numeric" });
export const when = (n: number) =>
  dateText(n) +
  " · " +
  new Date(n).toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" });

export function useRefresh() {
  const trpc = useTRPC();
  const client = useQueryClient();
  return (options?: { discarded: string }) => {
    if (options?.discarded) {
      // The detail observer can still be mounted until navigation commits.
      client.removeQueries({
        queryKey: trpc.newsletters.campaign.queryKey({ id: options.discarded }),
      });
      return client.invalidateQueries({ queryKey: trpc.newsletters.overview.queryKey() });
    }
    return client.invalidateQueries({ queryKey: trpc.newsletters.pathKey() });
  };
}

export function Notice({ children }: { children: React.ReactNode }) {
  return (
    <div
      role="alert"
      className="my-3 flex items-start gap-2 rounded-xl bg-amber-500/10 p-3 text-[13px] leading-5 text-amber-900 dark:text-amber-200"
    >
      <AlertCircle className="mt-0.5 size-4 shrink-0" />
      <span>{children}</span>
    </div>
  );
}

const badges = {
  scheduled: [Clock, "Scheduled", "bg-blue-500/10 text-blue-700 dark:text-blue-300"],
  sending: [Send, "Sending", "bg-violet-500/10 text-violet-700 dark:text-violet-300"],
  paused: [Pause, "Paused", "bg-amber-500/10 text-amber-800 dark:text-amber-300"],
  draft: [FileText, "Draft", "bg-foreground/5 text-muted-foreground"],
  completed: [Check, "Completed", "bg-emerald-500/10 text-emerald-700 dark:text-emerald-300"],
  cancelled: [X, "Cancelled", "bg-foreground/5 text-muted-foreground"],
} as const;
export function Status({ state }: { state: Campaign["state"] }) {
  const [Icon, label, color] = badges[state];
  return (
    <span
      className={cn(
        "inline-flex items-center gap-1.5 rounded-full px-2.5 py-1 text-xs font-medium",
        color,
      )}
    >
      <Icon className="size-3.5" />
      {label}
    </span>
  );
}

export function Paging({
  offset,
  more,
  onChange,
}: {
  offset: number;
  more: boolean;
  onChange: (n: number) => void;
}) {
  if (!more && !offset) return null;
  return (
    <div className="flex items-center justify-end gap-2 py-3 text-xs text-muted-foreground">
      Page {offset / 25 + 1}
      <Button
        variant="ghost"
        size="icon"
        disabled={!offset}
        onClick={() => onChange(offset - 25)}
        aria-label="Previous page"
      >
        <ChevronLeft />
      </Button>
      <Button
        variant="ghost"
        size="icon"
        disabled={!more}
        onClick={() => onChange(offset + 25)}
        aria-label="Next page"
      >
        <ChevronRight />
      </Button>
    </div>
  );
}

export function ListPicker({
  lists,
  value,
  onChange,
}: {
  lists: Audience[];
  value: string;
  onChange: (value: string) => void;
}) {
  return (
    <select
      aria-label="Mailing list"
      value={value}
      onChange={(e) => onChange(e.target.value)}
      className={field}
    >
      {lists.map((l) => (
        <option key={l.id} value={l.id} className="bg-background text-foreground">
          {l.name} · {format(l.active)}
        </option>
      ))}
    </select>
  );
}
