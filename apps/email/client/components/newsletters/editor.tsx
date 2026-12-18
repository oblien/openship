import { MailboxAvatar } from "@/components/ui/avatar";
import { useActiveConnection } from "@/hooks/use-connections";
import { useEffect, useState } from "react";
import { useBeforeUnload, useBlocker } from "react-router";
import { AudienceDialog } from "./audience";
import { useMutation } from "@tanstack/react-query";
import { ArrowRight, Check, Link2, Monitor, Smartphone, X } from "lucide-react";
import { Button } from "@/components/ui/button";
import { useTRPC } from "@/providers/query-provider";
import {
  renderNewsletter,
  type NewsletterContent,
} from "../../../server/src/lib/newsletter-content";
import {
  field,
  format,
  ListPicker,
  muted,
  Notice,
  useRefresh,
  type Campaign,
  type Overview,
  type Review,
} from "./shared";

export function Preview({ content, list }: { content: NewsletterContent; list: string }) {
  const [mobile, setMobile] = useState(false);
  const { html } = renderNewsletter(
    {
      ...content,
      subject: content.subject || "Your subject goes here",
      body: content.body || "Start writing to see your newsletter here.",
    },
    list,
    "#",
  );
  return (
    <section
      aria-label="Email preview"
      className="flex min-w-0 flex-col rounded-2xl bg-foreground/[0.04] p-3 sm:p-5"
    >
      <div className="mb-4 flex items-center justify-between gap-3">
        <span className="text-[13px] font-medium text-muted-foreground">Email preview</span>
        <div className="flex gap-1 rounded-lg bg-foreground/5 p-1">
          {[false, true].map((small) => {
            const Icon = small ? Smartphone : Monitor;
            return (
              <button
                key={String(small)}
                type="button"
                aria-label={small ? "Mobile preview" : "Desktop preview"}
                aria-pressed={small === mobile}
                onClick={() => setMobile(small)}
                className="rounded-md px-2.5 py-1.5 text-muted-foreground aria-pressed:bg-background aria-pressed:text-foreground aria-pressed:shadow-sm"
              >
                <Icon className="size-4" />
              </button>
            );
          })}
        </div>
      </div>
      <iframe
        title="Newsletter content"
        sandbox=""
        referrerPolicy="no-referrer"
        srcDoc={html
          .replace(/href="[^"]+"/g, 'href="#"')
          .replace(
            '<html lang="en">',
            '<html lang="en"><meta http-equiv="Content-Security-Policy" content="default-src \'none\'; style-src \'unsafe-inline\'">',
          )}
        style={{ minHeight: 390 }}
        className={
          "mx-auto w-full flex-1 rounded-xl bg-white shadow-sm " + (mobile ? "max-w-[320px]" : "")
        }
      />
    </section>
  );
}

export function Editor({
  data,
  draft,
  initialList,
  onSave,
  onDirty,
}: {
  data: Overview;
  draft?: Campaign;
  initialList: string;
  onSave: (id: string, review?: Review) => void;
  onDirty: (value: boolean) => void;
}) {
  const trpc = useTRPC();
  const refresh = useRefresh();
  const save = useMutation(trpc.newsletters.save.mutationOptions());
  const { data: connection } = useActiveConnection();
  const [listId, setList] = useState(draft?.listId || initialList);
  const list = data.lists.find((l) => l.id === listId) ?? data.lists[0];
  const [subject, setSubject] = useState(draft?.subject ?? "");
  const [body, setBody] = useState(draft?.body ?? "");
  const [link, setLink] = useState(draft?.button);
  const [saving, setSaving] = useState(false);
  const [dialog, setDialog] = useState<"new" | "add">();
  const [original] = useState({ subject, body, listId, link, revision: draft?.revision });
  const dirty =
    !saving &&
    (original.subject !== subject ||
      original.body !== body ||
      original.listId !== listId ||
      original.link?.url !== link?.url ||
      original.link?.label !== link?.label);
  useEffect(() => {
    onDirty(dirty);
    return () => onDirty(false);
  }, [dirty, onDirty]);
  useBeforeUnload((event) => {
    if (dirty) event.preventDefault();
  });
  useBlocker(() => dirty && !window.confirm("Discard unsaved newsletter changes?"));
  let url: URL | undefined;
  try {
    if (link) url = new URL(link.url);
  } catch {
    /* Incomplete URL while editing. */
  }
  const valid =
    !!subject.trim() &&
    !!body.trim() &&
    (!link || (link.label.trim() && url?.protocol === "https:" && !url.username && !url.password));
  async function persist(review: boolean) {
    if (!valid || saving) return;
    setSaving(true);
    try {
      const result = await save.mutateAsync({
        mailboxId: data.mailboxId,
        listId: list.id,
        subject,
        body,
        button: link,
        existing: draft && { id: draft.id, revision: original.revision! },
      });
      await refresh();
      onSave(result.id, review ? { revision: result.revision, audience: list } : undefined);
    } catch {
      setSaving(false);
    }
  }
  return (
    <div className="grid min-w-0 gap-7 lg:grid-cols-[1fr_1fr] lg:gap-10">
      <div className="min-w-0 space-y-5">
        <div className="flex items-center gap-3">
          <MailboxAvatar
            account={data.sender}
            image={connection?.email === data.sender.email ? connection.picture : undefined}
            className="size-10 rounded-xl"
          />
          <div className="min-w-0 text-[13px]">
            <p className="truncate font-medium">{data.sender.name || data.sender.email}</p>
            <p className="truncate text-muted-foreground">
              {data.sender.name ? data.sender.email : "Sending from this mailbox"}
            </p>
          </div>
        </div>
        <div>
          <div className="mb-2 flex justify-between text-[13px]">
            <span className="font-medium">Subscriber group</span>
            <div className="flex gap-3 text-muted-foreground">
              <button className="hover:text-foreground" onClick={() => setDialog("add")}>
                Add subscribers
              </button>
              <button className="hover:text-foreground" onClick={() => setDialog("new")}>
                New group
              </button>
            </div>
          </div>
          <ListPicker value={list.id} lists={data.lists} onChange={setList} />
        </div>
        <label className="block text-[13px] font-medium">
          Subject
          <input
            autoFocus
            maxLength={160}
            className={field + " mt-2"}
            placeholder="Give your email a subject"
            value={subject}
            onChange={(e) => setSubject(e.target.value)}
          />
        </label>
        <label className="block text-[13px] font-medium">
          Message
          <textarea
            className={field + " mt-2 min-h-60 resize-y py-3 leading-6"}
            maxLength={25_000}
            placeholder="Write to your subscribers…"
            value={body}
            onChange={(e) => setBody(e.target.value)}
          />
        </label>
        {link ? (
          <div className="space-y-2">
            <div className="flex items-center justify-between text-[13px] font-medium">
              Button
              <button aria-label="Remove button" onClick={() => setLink(undefined)}>
                <X className="size-4" />
              </button>
            </div>
            <div className="flex flex-col gap-2 sm:flex-row">
              <input
                aria-label="Button text"
                className={field + " sm:w-2/5 sm:shrink-0"}
                maxLength={60}
                placeholder="Read more"
                value={link.label}
                onChange={(e) => setLink({ ...link, label: e.target.value })}
              />
              <input
                aria-label="Button URL"
                className={field + " sm:flex-1"}
                maxLength={1500}
                type="url"
                placeholder="https://example.com"
                value={link.url}
                onChange={(e) => setLink({ ...link, url: e.target.value })}
              />
            </div>
            {link.url && (!url || url.protocol !== "https:" || url.username || url.password) && (
              <Notice>Use an HTTPS link without credentials.</Notice>
            )}
          </div>
        ) : (
          <button
            className="flex items-center gap-2 text-[13px] font-medium"
            onClick={() => setLink({ label: "", url: "" })}
          >
            <Link2 className="size-4" /> Add a button
          </button>
        )}
        <p className={muted + " flex gap-2"}>
          <Check className="mt-0.5 size-4 shrink-0 text-emerald-500" />A personal unsubscribe link
          is included in every email.
        </p>
        {!list.active && (
          <Notice>Add subscribers to this group before sending. You can save a draft now.</Notice>
        )}
        {data.issue && <Notice>{data.issue}</Notice>}
        {save.error && (
          <Notice>
            {save.error.message.startsWith("[")
              ? "Check the subject, message and button URL."
              : save.error.message}
          </Notice>
        )}
        <div className="flex flex-wrap items-center justify-end gap-2 border-t border-border/60 pt-5">
          <Button variant="ghost" disabled={!valid || saving} onClick={() => void persist(false)}>
            Save draft
          </Button>
          <Button
            disabled={!valid || saving || !list.active || !!data.issue}
            onClick={() => void persist(true)}
          >
            Review send · {format(list.active)} <ArrowRight />
          </Button>
        </div>
      </div>
      <Preview content={{ subject, body, button: link }} list={list.name} />
      {dialog && (
        <AudienceDialog
          mailboxId={data.mailboxId}
          key={dialog}
          open={{ type: dialog }}
          list={list}
          close={() => setDialog(undefined)}
          created={(id) => {
            setList(id);
            setDialog("add");
          }}
        />
      )}
    </div>
  );
}
