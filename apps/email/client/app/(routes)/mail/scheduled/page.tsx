import { useEffect, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useTRPC } from "@/providers/query-provider";
import { Button } from "@/components/ui/button";
import { MailPanels } from "@/components/mail/mail-panels";
import { MailListFilter, MailToolbar } from "@/components/mail/mail-toolbar";
import { EmptyReader } from "@/components/mail/empty-reader";
import { Skeleton } from "@/components/ui/skeleton";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { ChevronLeft, ChevronRight } from "@/components/icons/icons";
import { MailIcon } from "@/components/icons/mail-icons";
import {
  ScheduledMessage,
  ScheduledReader,
  useScheduledActions,
} from "@/components/mail/scheduled-message";

const tabs = { upcoming: "Upcoming", history: "History" } as const;
const pageSize = 20;

export default function ScheduledPage() {
  const trpc = useTRPC();
  const queryClient = useQueryClient();
  const [view, setView] = useState<keyof typeof tabs>("upcoming");
  const [offset, setOffset] = useState(0);
  const [filter, setFilter] = useState("");
  const [selected, setSelected] = useState<{ id: string; editRevision?: number } | null>(null);
  const jobs = useQuery(trpc.outbox.list.queryOptions({ offset, view }, { refetchInterval: 5000 }));
  const refresh = () => {
    void queryClient.invalidateQueries({ queryKey: trpc.outbox.pathKey() });
  };
  const refreshList = () => {
    void queryClient.invalidateQueries({ queryKey: trpc.outbox.list.pathKey() });
  };
  const actions = useScheduledActions(refreshList);
  const query = filter.trim().toLowerCase();
  const page = jobs.data?.items ?? [];
  const items = query
    ? page.filter((item) =>
        [item.subject || "(No subject)", ...item.to].some((field) =>
          field.toLowerCase().includes(query),
        ),
      )
    : page;
  const current = items.find((item) => item.id === selected?.id);
  const paginated = offset > 0 || jobs.data?.hasMore;
  const changePage = (offset: number) => {
    setSelected(null);
    setFilter("");
    setOffset(offset);
  };

  // Removing the last item on a page should take the user back to existing items.
  useEffect(() => {
    if (jobs.isSuccess && !jobs.data.items.length && offset > 0) {
      setSelected(null);
      setFilter("");
      setOffset((value) => Math.max(0, value - pageSize));
    }
  }, [jobs.isSuccess, jobs.data, offset]);
  const timezone = Intl.DateTimeFormat().resolvedOptions().timeZone.replaceAll("_", " ");
  const upcoming = view === "upcoming";
  const empty = jobs.isSuccess && jobs.data.items.length === 0;
  const list = (
    <section
      aria-label="Scheduled mail"
      className="flex h-dvh min-w-0 flex-col overflow-hidden md:h-[calc(100dvh-10px)]"
    >
      <h1 className="sr-only">Scheduled</h1>
      <MailToolbar
        onRefresh={refresh}
        refreshing={jobs.isFetching}
        refreshLabel="Refresh scheduled mail"
      >
        <MailListFilter
          label={paginated ? "Search this page" : upcoming ? "Search scheduled" : "Search history"}
          value={filter}
          onChange={(value) => {
            setSelected(null);
            setFilter(value);
          }}
        />
      </MailToolbar>
      <Tabs
        value={view}
        onValueChange={(value) => {
          setView(value as typeof view);
          changePage(0);
        }}
        className="flex min-h-0 flex-1 flex-col"
      >
        <div className="@container mx-5 flex shrink-0 items-center justify-between gap-3 pt-2">
          <TabsList
            aria-label="Scheduled mail"
            className="h-10 gap-5 rounded-none bg-transparent p-0"
          >
            {Object.entries(tabs).map(([value, label]) => (
              <TabsTrigger
                key={value}
                value={value}
                className="h-full cursor-pointer rounded-none border-b-2 border-transparent p-0 text-[13px] hover:text-foreground data-[state=active]:border-foreground data-[state=active]:bg-transparent data-[state=active]:shadow-none"
              >
                {label}
              </TabsTrigger>
            ))}
          </TabsList>
          <span
            className="text-muted-foreground flex min-w-0 items-center gap-1.5 text-xs"
            title={timezone}
          >
            <MailIcon name="clock" className="size-3.5" />
            <span className="sr-only truncate @[240px]:not-sr-only">{timezone}</span>
          </span>
        </div>
        <TabsContent value={view} className="m-0 min-h-0 flex-1 overflow-y-auto py-1">
          {jobs.isPending ? (
            <div role="status" aria-label="Loading scheduled mail" className="space-y-2 p-2">
              {[0, 1, 2].map((index) => (
                <Skeleton key={index} className="h-20 rounded-xl bg-primary/5" />
              ))}
            </div>
          ) : jobs.isError ? (
            <div
              role="alert"
              className="flex min-h-60 flex-col items-center justify-center gap-3 p-6 text-center"
            >
              <p className="text-sm">Could not load scheduled mail.</p>
              <Button variant="ghost" size="sm" onClick={refresh}>
                Try again
              </Button>
            </div>
          ) : empty ? (
            <div className="flex min-h-full flex-col items-center justify-center px-5 pb-12 text-center">
              <MailIcon
                name={upcoming ? "scheduled" : "clock"}
                className="text-iconLight dark:text-iconDark mb-3 size-7"
              />
              <h2 className="text-sm font-medium">
                {upcoming ? "Nothing scheduled" : "No history yet"}
              </h2>
              <p className="text-muted-foreground mt-1 max-w-60 text-sm">
                {upcoming
                  ? "Choose Send later when writing an email."
                  : "Sent and cancelled items will appear here."}
              </p>
            </div>
          ) : items.length === 0 ? (
            <div className="flex min-h-full flex-col items-center justify-center gap-2 px-5 pb-12 text-center">
              <p className="text-sm">No matching emails</p>
              <Button variant="ghost" size="sm" onClick={() => setFilter("")}>
                Clear search
              </Button>
            </div>
          ) : (
            items.map((item) => (
              <ScheduledMessage
                key={item.id}
                item={item}
                selected={current?.id === item.id}
                actions={actions}
                onSelect={() => setSelected({ id: item.id })}
                onEdit={() => setSelected({ id: item.id, editRevision: item.revision })}
              />
            ))
          )}
        </TabsContent>
      </Tabs>
      {paginated && (
        <footer className="flex shrink-0 items-center justify-between border-t border-border/40 px-4 py-2">
          <p className="text-muted-foreground text-xs" aria-live="polite">
            Page {offset / pageSize + 1}
          </p>
          <div className="flex items-center gap-1">
            <Button
              variant="ghost"
              size="icon"
              className="size-8"
              aria-label="Previous page"
              disabled={offset === 0 || jobs.isFetching}
              onClick={() => changePage(Math.max(0, offset - pageSize))}
            >
              <ChevronLeft className="fill-current" />
            </Button>
            <Button
              variant="ghost"
              size="icon"
              className="size-8"
              aria-label="Next page"
              disabled={!jobs.data?.hasMore || jobs.isFetching}
              onClick={() => changePage(offset + pageSize)}
            >
              <ChevronRight className="fill-current" />
            </Button>
          </div>
        </footer>
      )}
    </section>
  );

  return (
    <div className="rounded-inherit z-5 relative flex p-0 md:mr-0.5 md:mt-1">
      <MailPanels
        mailList={list}
        hasThread={!!current}
        readingPane={
          <div className="h-dvh md:h-[calc(100dvh-10px)]">
            {current ? (
              <ScheduledReader
                key={current.id}
                item={current}
                actions={actions}
                editing={selected?.editRevision === current.revision}
                onEdit={() => setSelected({ id: current.id, editRevision: current.revision })}
                onCancelEdit={() => setSelected({ id: current.id })}
                onClose={() => setSelected(null)}
                onChange={refreshList}
              />
            ) : (
              <EmptyReader
                title={empty && upcoming ? "Send an email later" : "Select an email"}
                description={
                  empty && upcoming
                    ? "Write a message and pick a time to send it."
                    : upcoming
                      ? "Review a scheduled email or an assistant proposal."
                      : "Choose a sent or cancelled email to view its details."
                }
              />
            )}
          </div>
        }
      />
    </div>
  );
}
