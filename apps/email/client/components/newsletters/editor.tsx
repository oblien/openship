import { ComposerSender } from "@/components/create/composer-sender";
import {
  ComposerActions,
  ComposerBody,
  ComposerFields,
  ComposerFrame,
  ComposerSubject,
  ComposerWindow,
  FormattingButton,
} from "@/components/create/composer-layout";
import { Toolbar } from "@/components/create/toolbar";
import { MailIcon } from "@/components/icons/mail-icons";
import { Dialog, DialogContent, DialogTitle, DialogClose } from "@/components/ui/dialog";
import useComposeEditor from "@/hooks/use-compose-editor";
import { useActiveConnection } from "@/hooks/use-connections";
import { useRef, useState } from "react";
import { useEditorState } from "@tiptap/react";
import { useBeforeUnload, useBlocker } from "react-router";
import { AudienceDialog } from "./audience";
import { useMutation } from "@tanstack/react-query";
import { Eye, FolderPlus, Link2, Monitor, Smartphone, UserPlus, X } from "lucide-react";
import { Button } from "@/components/ui/button";
import { useTRPC } from "@/providers/query-provider";
import {
  renderNewsletter,
  messageHtml,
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
  dialog,
}: {
  content: NewsletterContent;
  list: string;
  dialog?: boolean;
}) {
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
      className={
        "flex min-w-0 flex-col rounded-2xl p-3 sm:p-5 " + (dialog ? "" : "bg-foreground/[0.04]")
      }
    >
      <div className="mb-4 flex items-center justify-between gap-3">
        {dialog ? (
          <DialogTitle className="mr-auto text-sm font-medium">Email preview</DialogTitle>
        ) : (
          <span className="text-[13px] font-medium text-muted-foreground">Email preview</span>
        )}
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
        {dialog && (
          <DialogClose asChild>
            <Button size="icon" variant="ghost" aria-label="Close preview">
              <X />
            </Button>
          </DialogClose>
        )}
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
        style={{ minHeight: "clamp(320px, 64dvh, 640px)" }}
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
  const [formatting, setFormatting] = useState(false);
  const [preview, setPreview] = useState(false);
  const [dialog, setDialog] = useState<"new" | "add">();
  const [original] = useState(() => ({
    subject,
    listId,
    link,
    markup: draft ? messageHtml(draft) : undefined,
  }));
  const editor = useComposeEditor({
    initialValue: original.markup,
    placeholder: "Write your newsletter…",
    ariaLabel: "Newsletter message",
    formattingOnly: true,
  });
  const [initialDoc] = useState(editor.state.doc);
  // Serialize HTML only for preview and save, never on every keystroke.
  const { changed, empty, tooLong } = useEditorState({
    editor,
    selector: ({ editor }) => {
      const doc = editor.state.doc;
      const text = doc.textContent;
      return { changed: !doc.eq(initialDoc), empty: !text.trim(), tooLong: text.length > 25_000 };
    },
  });

  const saving = save.isPending || save.isSuccess;
  const dirty =
    !saving &&
    (original.subject !== subject ||
      changed ||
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
    !!list && !!subject.trim() && !empty && !tooLong && linkOk && (!link || !!link.label.trim());
  const title = draft ? "Edit draft" : "New campaign";

  function persist(review: boolean) {
    if (!list || !valid || saving) return;
    save.mutate(
      {
        mailboxId: data.mailboxId,
        listId: list.id,
        subject,
        body: { html: editor.getHTML() },
        button: link,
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
                disabled={!list}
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
              <ComposerBody
                editor={editor}
                className="min-h-[clamp(140px,33dvh,300px)] newsletter-message"
              />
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
              </p>
              {formatting && <Toolbar editor={editor} />}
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
              <FormattingButton open={formatting} toggle={() => setFormatting(!formatting)} />
              {!link && (
                <Button
                  aria-label="Add a button"
                  title="Add a button"
                  size="xs"
                  variant="outline"
                  onClick={() => setLink({ label: "", url: "" })}
                >
                  <Link2 />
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
        <Dialog open={preview} onOpenChange={setPreview}>
          <DialogContent
            aria-describedby={undefined}
            showOverlay
            className="max-h-[92dvh] w-[calc(100vw-2rem)] max-w-2xl overflow-y-auto rounded-2xl p-0"
          >
            {preview && list && (
              <Preview
                dialog
                content={{
                  subject,
                  body: "",
                  formatted: empty ? undefined : editor.getHTML(),
                  button: link,
                }}
                list={list.name}
              />
            )}
          </DialogContent>
        </Dialog>
      </DialogContent>
    </Dialog>
  );
}
