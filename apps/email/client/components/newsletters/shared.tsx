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
  ChevronDown,
  FolderClosed,
  Users,
  ChevronLeft,
  ChevronRight,
  Clock,
  FileText,
  ListOrdered,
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
  queued: [ListOrdered, "Queued"],
  scheduled: [Clock, "Scheduled"],
  sending: [Send, "Sending"],
  paused: [Pause, "Paused"],
  draft: [FileText, "Draft"],
  completed: [Check, "Completed"],
  cancelled: [X, "Cancelled"],
} as const;
export function Status({ campaign }: { campaign: Pick<Campaign, "state" | "queued"> }) {
  const [Icon, label] = badges[campaign.queued ? "queued" : campaign.state];
  return (
    <span className="inline-flex items-center gap-2 text-[13px] text-foreground/80">
      <Icon className="size-4 text-muted-foreground" aria-hidden="true" />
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

export function GroupIcon() {
  return <FolderClosed className="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />;
}

export function ListPicker({
  lists,
  value,
  onChange,
  all,
  inline,
}: {
  lists: Audience[];
  value: string;
  onChange: (value: string) => void;
  all?: number;
  inline?: boolean;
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
            "flex min-w-0 items-center gap-2.5 font-medium hover:bg-foreground/[0.04] data-[state=open]:border-foreground/30",
            inline ? "max-w-full rounded-full border px-2.5 py-1 text-sm" : field,
          )}
        >
          {selected?.id ? (
            <GroupIcon />
          ) : (
            <Users className="size-4 shrink-0 text-muted-foreground" />
          )}
          <span className="truncate">{selected?.name ?? "Choose group"}</span>
          {selected && (
            <span className="text-xs tabular-nums text-muted-foreground">
              {format(selected.active)}
            </span>
          )}
          <ChevronDown className="ml-auto size-4 shrink-0 text-muted-foreground" />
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
                {l.id ? <GroupIcon /> : <Users className="mx-0.5" />}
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
