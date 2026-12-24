import { ComposerSender } from "@/components/create/composer-sender";
import {
  ComposerActions,
  ComposerFields,
  ComposerFrame,
  ComposerSubject,
  ComposerWindow,
} from "@/components/create/composer-layout";
import { MailIcon } from "@/components/icons/mail-icons";
import { Dialog, DialogContent, DialogTitle } from "@/components/ui/dialog";
import { useActiveConnection } from "@/hooks/use-connections";
import { useRef, useState } from "react";
import { ComposerPreview } from "@/components/create/composer-preview";
import { useComposerContent } from "@/components/create/composer-content";
import { useBeforeUnload, useBlocker } from "react-router";
import { AudienceDialog } from "./audience";
import { useMutation } from "@tanstack/react-query";
import { Eye, FolderPlus, MousePointerClick, UserPlus, X } from "lucide-react";
import { Button } from "@/components/ui/button";
import { useTRPC } from "@/providers/query-provider";
import {
  renderNewsletter,
  messageHtml,
  newsletterImageUsage,
  newsletterButtonUrl,
  type NewsletterContent,
} from "../../../server/src/lib/newsletter-content";
import {
  field,
  format,
  ListPicker,
  Notice,
  useRefresh,
  type Campaign,
  type Overview,
  type Review,
} from "./shared";

export function Preview({
  content,
  list,
  onClose,
}: {
  content: NewsletterContent;
  list: string;
  onClose?: () => void;
}) {
  const { html } = renderNewsletter(
    {
      ...content,
      subject: content.subject || "Your subject goes here",
      body: content.body || "Start writing to see your newsletter here.",
    },
    list,
    "#",
  );
  return <ComposerPreview html={html} onClose={onClose} />;
}

export function Editor({
  data,
  draft,
  initialList,
  onSave,
  close,
}: {
  data: Overview;
  draft?: Campaign;
  initialList: string;
  onSave: (id: string, review?: Review) => void;
  close: () => void;
}) {
  const trpc = useTRPC();
  const refresh = useRefresh();
  const save = useMutation(trpc.newsletters.save.mutationOptions());
  const { data: connection } = useActiveConnection();
  const subjectField = useRef<HTMLInputElement>(null);
  const [listId, setList] = useState(draft?.listId || initialList);
  const list = data.lists.find((l) => l.id === listId);
  const [subject, setSubject] = useState(draft?.subject ?? "");
  const [link, setLink] = useState(draft?.button);
  const [preview, setPreview] = useState(false);
  const [dialog, setDialog] = useState<"new" | "add">();
  const [hideHeading, setHideHeading] = useState(draft?.hideHeading ?? false);
  const [original] = useState(() => ({
    subject,
    listId,
    link,
    hideHeading,
    markup: draft ? messageHtml(draft) : undefined,
  }));
  const content = useComposerContent({
    initialValue: original.markup,
    externalPreview: true,
    placeholder: "Write your newsletter…",
    ariaLabel: "Newsletter message",
    className: "min-h-[clamp(140px,33dvh,300px)] newsletter-message",
  });
  const { error: imageLimit, extra } = newsletterImageUsage(content.images);
  const empty = !content.text.trim();
  const tooLong = content.text.length > 25_000;
  const saving = save.isPending || save.isSuccess;
  const dirty =
    !saving &&
    (original.subject !== subject ||
      content.changed ||
      original.hideHeading !== hideHeading ||
      original.listId !== listId ||
      original.link?.url !== link?.url ||
      original.link?.label !== link?.label);
  useBeforeUnload((event) => {
    if (dirty) event.preventDefault();
  });
  const discard = () => !dirty || window.confirm("Discard unsaved newsletter changes?");
  useBlocker(() => !discard());
  const linkOk = !link || newsletterButtonUrl(link.url);
  const valid =
    !!list &&
    !!subject.trim() &&
    !empty &&
    !tooLong &&
    !content.error &&
    !imageLimit &&
    linkOk &&
    (!link || !!link.label.trim());
  const title = draft ? "Edit draft" : "New campaign";

  function persist(review: boolean) {
    if (!list || !valid || saving) return;
    save.mutate(
      {
        mailboxId: data.mailboxId,
        listId: list.id,
        subject,
        body: { html: content.getHtml() },
        button: link,
        hideHeading,
        existing: draft && { id: draft.id, revision: draft.revision },
      },
      {
        async onSuccess(result) {
          await refresh();
          onSave(result.id, review ? { revision: result.revision, audience: list } : undefined);
        },
      },
    );
  }

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !saving && discard()) close();
      }}
    >
      <DialogContent
        aria-describedby={undefined}
        onOpenAutoFocus={(e) => {
          e.preventDefault();
          subjectField.current?.focus();
        }}
        className="z-99 h-dvh w-screen max-w-none border-none bg-[#FAFAFA] p-0 shadow-none dark:bg-[#141414]"
      >
        <ComposerWindow
          tools={
            <>
              <DialogTitle className="truncate text-sm font-medium">{title}</DialogTitle>
              <Button
                size="xs"
                variant="ghost"
                className="ml-auto"
                disabled={!list || !!content.error}
                onClick={() => setPreview(true)}
              >
                <Eye />
                Preview
              </Button>
            </>
          }
        >
          <ComposerFrame className="mb-5 max-h-[min(660px,calc(100dvh-5rem))] border sm:mb-12">
            <ComposerFields>
              <div className="flex shrink-0 items-center gap-2 border-b border-[#E7E7E7] px-3 py-2.5 dark:border-[#252525]">
                <span className="text-sm font-medium text-muted-foreground dark:text-[#8C8C8C]">
                  To:
                </span>
                <ListPicker inline lists={data.lists} value={listId} onChange={setList} />
                <div className="ml-auto flex shrink-0 items-center gap-1">
                  <Button
                    variant="ghost"
                    size="xs"
                    aria-label="Add subscribers"
                    title="Add subscribers"
                    disabled={!list}
                    onClick={() => setDialog("add")}
                  >
                    <UserPlus />
                    <span className="hidden sm:inline">Add subscribers</span>
                  </Button>
                  <Button
                    variant="ghost"
                    size="xs"
                    aria-label="New group"
                    title="New group"
                    onClick={() => setDialog("new")}
                  >
                    <FolderPlus />
                    <span className="hidden sm:inline">New group</span>
                  </Button>
                </div>
              </div>
              <ComposerSender
                readOnly
                email={data.sender.email}
                defaultName={data.sender.name ?? ""}
                picture={connection?.email === data.sender.email ? connection.picture : undefined}
              />
              <ComposerSubject
                ref={subjectField}
                placeholder="Give your newsletter a subject"
                maxLength={160}
                value={subject}
                onChange={(e) => setSubject(e.target.value)}
              />
              {content.body}
              {link && (
                <div className="flex shrink-0 items-start gap-2 border-t px-3 py-2.5">
                  <div className="flex min-w-0 flex-1 flex-col gap-2 sm:flex-row">
                    <input
                      autoFocus
                      aria-label="Button text"
                      className={field + " sm:w-2/5 sm:shrink-0"}
                      maxLength={60}
                      placeholder="Button text"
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
                  <Button
                    size="icon"
                    variant="ghost"
                    aria-label="Remove button"
                    onClick={() => setLink(undefined)}
                  >
                    <X />
                  </Button>
                </div>
              )}
            </ComposerFields>
            <div className="max-h-[30dvh] shrink-0 overflow-y-auto bg-white px-3 dark:bg-[#202020]">
              {!list && <Notice>Choose a subscriber group.</Notice>}
              {list && !list.active && (
                <Notice>Add subscribers before sending. You can save a draft now.</Notice>
              )}
              {link?.url && !linkOk && <Notice>Use an HTTPS link without credentials.</Notice>}
              {tooLong && <Notice>Keep your message under 25,000 characters.</Notice>}
              {imageLimit && <Notice>{imageLimit}</Notice>}
              {data.issue && <Notice>{data.issue}</Notice>}
              {save.error && (
                <Notice>
                  {save.error.message.startsWith("[")
                    ? "Check the subject, message and button URL."
                    : save.error.message}
                </Notice>
              )}
              <p className="flex items-center gap-1.5 py-2 text-xs text-muted-foreground">
                <MailIcon name="shield-check" />
                Each subscriber gets a private unsubscribe link.
                {!imageLimit && extra > 0 && (
                  <span role="status">
                    Uploaded images use {extra} extra {extra === 1 ? "send" : "sends"} per
                    subscriber.
                  </span>
                )}
              </p>
              <label className="flex items-center gap-2 pb-2 text-xs text-muted-foreground">
                <input
                  type="checkbox"
                  checked={!hideHeading}
                  onChange={(e) => setHideHeading(!e.target.checked)}
                />
                Show the group name and subject above the message
              </label>
            </div>
            <ComposerActions className="flex-wrap items-center justify-start gap-2">
              <Button
                size="xs"
                disabled={!valid || saving || !list?.active || !!data.issue}
                onClick={() => persist(true)}
              >
                Review send{" "}
                {list?.active ? (
                  <span className="rounded bg-background/15 px-1.5 text-xs tabular-nums">
                    {format(list.active)}
                  </span>
                ) : null}
              </Button>
              {content.formattingButton}
              {!link && (
                <Button
                  aria-label="Add a button"
                  title="Add a button"
                  size="xs"
                  variant="outline"
                  onClick={() => setLink({ label: "", url: "" })}
                >
                  <MousePointerClick />
                  <span className="hidden sm:inline">Add a button</span>
                </Button>
              )}
              <Button
                className="ml-auto"
                size="xs"
                variant="ghost"
                disabled={!valid || saving}
                onClick={() => persist(false)}
              >
                Save draft
              </Button>
            </ComposerActions>
          </ComposerFrame>
        </ComposerWindow>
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
        {preview && list && (
          <Preview
            onClose={() => setPreview(false)}
            content={{
              subject,
              body: "",
              formatted: empty ? undefined : content.getHtml(),
              button: link,
              hideHeading,
            }}
            list={list.name}
          />
        )}
      </DialogContent>
    </Dialog>
  );
}
