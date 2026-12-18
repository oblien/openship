import { useState } from "react";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import {
  Command,
  CommandInput,
  CommandItem,
  CommandList,
  CommandEmpty,
} from "@/components/ui/command";
import { useQueryClient } from "@tanstack/react-query";
import {
  AlertCircle,
  Check,
  ChevronsUpDown,
  Users,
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
export type Subscriber = Routes["subscribers"]["items"][number];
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

// Avoid refreshing the directory every few seconds for a send scheduled days ahead.
export function refreshIn(nextAt?: number | null) {
  return nextAt ? Math.max(8_000, Math.min(300_000, nextAt - Date.now() + 1_000)) : false;
}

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

const colors = [
  "bg-indigo-500/10 text-indigo-700 dark:text-indigo-300",
  "bg-teal-500/10 text-teal-800 dark:text-teal-300",
  "bg-orange-500/10 text-orange-800 dark:text-orange-300",
  "bg-sky-500/10 text-sky-800 dark:text-sky-300",
  "bg-rose-500/10 text-rose-700 dark:text-rose-300",
  "bg-violet-500/10 text-violet-800 dark:text-violet-300",
];
export function tint(name: string) {
  const hash = Array.from(name).reduce((n, c) => (n * 31 + c.charCodeAt(0)) >>> 0, 0);
  return colors[hash % colors.length];
}

export function GroupDot({ name }: { name: string }) {
  return (
    <span className={cn("grid size-5 shrink-0 place-items-center rounded-md", tint(name))}>
      <span className="size-2 rounded-full bg-current opacity-80" />
    </span>
  );
}

export function ListPicker({
  lists,
  value,
  onChange,
  all,
}: {
  lists: Audience[];
  value: string;
  onChange: (value: string) => void;
  all?: number;
}) {
  const [open, setOpen] = useState(false);
  const options =
    all === undefined ? lists : [{ id: "", name: "All groups", active: all }, ...lists];
  const selected = options.find((l) => l.id === value);
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <button
          type="button"
          aria-label={"Subscriber group, " + (selected?.name ?? "Choose group")}
          className={cn(
            field,
            "flex items-center gap-2.5 font-medium shadow-sm shadow-black/[0.02] hover:bg-foreground/[0.03] data-[state=open]:border-foreground/30",
          )}
        >
          {selected?.id ? (
            <GroupDot name={selected.name} />
          ) : (
            <Users className="size-4 shrink-0 text-muted-foreground" />
          )}
          <span className="truncate">{selected?.name ?? "Choose group"}</span>
          {selected && (
            <span className="rounded-md bg-foreground/5 px-1.5 py-0.5 text-[11px] tabular-nums text-muted-foreground">
              {format(selected.active)}
            </span>
          )}
          <ChevronsUpDown className="ml-auto size-4 shrink-0 text-muted-foreground" />
        </button>
      </PopoverTrigger>
      <PopoverContent
        align="start"
        collisionPadding={12}
        sideOffset={7}
        className="z-[101] w-[max(20rem,var(--radix-popover-trigger-width))] max-w-[calc(100vw-1.5rem)] overflow-hidden rounded-2xl border-border/70 p-0 shadow-xl shadow-black/10 dark:shadow-black/40"
      >
        <Command label="Subscriber groups" className="rounded-none">
          <CommandInput placeholder="Find a group…" className="h-11 text-[13px]" />
          <CommandList className="max-h-[min(18rem,calc(var(--radix-popover-content-available-height)-3rem))] border-t border-border/60 p-1.5">
            <CommandEmpty className="p-4 text-center text-sm text-muted-foreground">
              No group found
            </CommandEmpty>
            {options.map((l) => (
              <CommandItem
                key={l.id}
                value={(l.id ? "group " : "") + l.name}
                className="gap-2.5 rounded-xl px-3 py-2.5 text-[13px] data-[selected=true]:bg-foreground/5"
                onSelect={() => {
                  onChange(l.id);
                  setOpen(false);
                }}
              >
                {l.id ? <GroupDot name={l.name} /> : <Users className="mx-0.5" />}
                <span className="min-w-0 flex-1 break-words">{l.name}</span>
                <span className="text-xs tabular-nums text-muted-foreground">
                  {format(l.active)} active
                </span>
                <Check className={cn("size-4", value !== l.id && "invisible")} />
              </CommandItem>
            ))}
          </CommandList>
        </Command>
      </PopoverContent>
    </Popover>
  );
}
