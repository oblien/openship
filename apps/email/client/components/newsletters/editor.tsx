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
import { useMemo, useRef, useState } from "react";
import { generateJSON, useEditorState } from "@tiptap/react";
import { useBeforeUnload, useBlocker } from "react-router";
import { AudienceDialog } from "./audience";
import { useMutation } from "@tanstack/react-query";
import {
  CodeXml,
  Eye,
  FolderPlus,
  ImagePlus,
  Link2,
  Monitor,
  MousePointerClick,
  Smartphone,
  UserPlus,
  X,
} from "lucide-react";
import { compressImage } from "@/lib/image-compression";
import { Button } from "@/components/ui/button";
import { useTRPC } from "@/providers/query-provider";
import {
  attachImages,
  detachImages,
  renderNewsletter,
  messageHtml,
  newsletterImageUsage,
  newsletterMarkup,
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

/** Email layouts use markup that the visual composer would remove, such as linked or sized images. */
const isDesign = (html: string) =>
  /<(?:table|div|center)\b|<(?!(?:span|mark)\b)[a-z]\w*\b[^>]*\sstyle="|<img\b[^>]*\s(?:width|height)=|<a\b[^>]*>\s*<img\b/i.test(
    html,
  );

const imageTypes = ["image/png", "image/jpeg", "image/gif", "image/webp"];

async function readImage(file: File) {
  if (!imageTypes.includes(file.type)) throw new Error("Choose a PNG, JPEG, GIF or WebP image.");
  // Twice the width of the message. Resizing would stop an animated GIF.
  const resized =
    file.type === "image/gif"
      ? file
      : await compressImage(file, { quality: "medium", maxWidth: 1200 });
  const smallest = resized.size < file.size ? resized : file;
  return new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result));
    reader.onerror = () => reject(new Error("This image could not be read."));
    reader.readAsDataURL(smallest);
  });
}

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
            '<html lang="en"><meta http-equiv="Content-Security-Policy" content="default-src \'none\'; img-src data: https:; style-src \'unsafe-inline\'">',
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
  const [hideHeading, setHideHeading] = useState(draft?.hideHeading ?? false);
  const [original] = useState(() => {
    const markup = draft ? messageHtml(draft) : undefined;
    return {
      subject,
      listId,
      link,
      hideHeading,
      markup,
      design: markup && isDesign(markup) ? detachImages(markup) : undefined,
    };
  });
  // HTML mode shows cid:image-N in place of each encoded file.
  const [source, setSource] = useState(original.design?.html);
  const [sourceImages, setSourceImages] = useState(original.design?.images ?? []);
  const sourceField = useRef<HTMLTextAreaElement>(null);
  const imageField = useRef<HTMLInputElement>(null);
  const [insert, setInsert] = useState<{ image?: string; value: string }>();
  const [imageError, setImageError] = useState<string>();
  const editor = useComposeEditor({
    initialValue: original.design ? undefined : original.markup,
    placeholder: "Write your newsletter…",
    ariaLabel: "Newsletter message",
  });
  const [initialDoc] = useState(editor.state.doc);
  // Serialize HTML only for preview and save, never on every keystroke.
  const composed = useEditorState({
    editor,
    selector: ({ editor }) => {
      const doc = editor.state.doc;
      const text = doc.textContent;
      const images: string[] = [];
      doc.descendants((node) => {
        const src = node.type.name === "image" ? String(node.attrs.src ?? "") : "";
        if (src.startsWith("data:") && !images.includes(src)) images.push(src);
      });
      return {
        changed: !doc.eq(initialDoc),
        empty: !text.trim(),
        tooLong: text.length > 25_000,
        ...newsletterImageUsage(images),
      };
    },
  });
  const written = useMemo(() => {
    if (source === undefined) return;
    const markup = newsletterMarkup(attachImages(source, sourceImages));
    const { html, images } = detachImages(markup);
    const text = html.replace(/<[^>]*>/g, " ").trim();
    return {
      changed: source !== original.design?.html,
      empty: !text,
      tooLong: text.length > 25_000 || html.length > 80_000,
      ...newsletterImageUsage(images),
    };
  }, [source, sourceImages, original]);
  const { changed, empty, tooLong, error: imageLimit, extra } = written ?? composed;
  const message = () =>
    source === undefined ? editor.getHTML() : attachImages(source, sourceImages);

  function toggleSource() {
    setInsert(undefined);
    if (source === undefined) {
      const { html, images } = detachImages(newsletterMarkup(editor.getHTML()));
      setSourceImages(images);
      setSource(empty ? "" : html);
      return;
    }
    const html = newsletterMarkup(attachImages(source, sourceImages));
    if (
      isDesign(html) &&
      !window.confirm(
        "The visual composer keeps text, links and images, but removes tables and custom styles. Continue?",
      )
    )
      return;
    editor.commands.setContent(generateJSON(html, editor.extensionManager.extensions));
    setSource(undefined);
  }

  async function chooseImage(file?: File) {
    setImageError(undefined);
    if (!file) return;
    try {
      setInsert({
        image: await readImage(file),
        value: file.name.replace(/\.[^.]+$/, "").replace(/[-_]+/g, " "),
      });
    } catch (error) {
      setImageError(error instanceof Error ? error.message : "This image could not be read.");
    }
  }

  function confirmInsert() {
    if (!insert) return;
    const { image, value } = insert;
    const alt = value.trim();
    if (image && source !== undefined) {
      const known = sourceImages.indexOf(image);
      const images = known < 0 ? [...sourceImages, image] : sourceImages;
      const n = (known < 0 ? images.length : known + 1).toString();
      const safeAlt = alt.replace(/&/g, "&amp;").replace(/"/g, "&quot;");
      const at = sourceField.current?.selectionStart ?? source.length;
      const tag = `<img src="cid:image-${n}" alt="${safeAlt}" style="display:block;max-width:100%;height:auto">`;
      setSourceImages(images);
      setSource(source.slice(0, at) + tag + source.slice(at));
    } else if (image) {
      editor.chain().focus().setImage({ src: image, alt }).run();
    } else if (alt) {
      const href = /^(?:https?:|mailto:|tel:)/i.test(alt) ? alt : "https://" + alt;
      const chain = editor.chain().focus().extendMarkRange("link");
      if (editor.state.selection.empty && !editor.isActive("link"))
        chain
          .insertContent({ type: "text", text: alt, marks: [{ type: "link", attrs: { href } }] })
          .run();
      else chain.setLink({ href }).run();
    } else {
      editor.chain().focus().extendMarkRange("link").unsetLink().run();
    }
    setInsert(undefined);
  }

  const saving = save.isPending || save.isSuccess;
  const dirty =
    !saving &&
    (original.subject !== subject ||
      changed ||
      (source === undefined) === !!original.design ||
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
        body: { html: message() },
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
              {source === undefined ? (
                <ComposerBody
                  editor={editor}
                  className="min-h-[clamp(140px,33dvh,300px)] newsletter-message"
                />
              ) : (
                <textarea
                  ref={sourceField}
                  aria-label="Newsletter HTML"
                  spellCheck={false}
                  placeholder="Paste your email HTML…"
                  value={source}
                  onChange={(e) => setSource(e.target.value)}
                  className="min-h-[clamp(140px,33dvh,300px)] flex-1 resize-none bg-white p-3 font-mono text-xs leading-5 outline-none dark:bg-[#202020]"
                />
              )}
              {insert && (
                <form
                  className="flex shrink-0 items-center gap-2 border-t px-3 py-2.5"
                  onSubmit={(e) => {
                    e.preventDefault();
                    confirmInsert();
                  }}
                >
                  {insert.image && (
                    <img src={insert.image} alt="" className="size-10 rounded-lg object-cover" />
                  )}
                  <input
                    autoFocus
                    aria-label={insert.image ? "Image description" : "Link address"}
                    className={field}
                    maxLength={insert.image ? 200 : 1500}
                    placeholder={
                      insert.image ? "Describe the image" : "https://example.com (empty to remove)"
                    }
                    value={insert.value}
                    onChange={(e) => setInsert({ ...insert, value: e.target.value })}
                  />
                  <Button type="submit" size="xs">
                    {insert.image ? "Insert image" : "Apply link"}
                  </Button>
                  <Button
                    type="button"
                    size="icon"
                    variant="ghost"
                    aria-label="Cancel"
                    onClick={() => setInsert(undefined)}
                  >
                    <X />
                  </Button>
                </form>
              )}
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
              {imageError && <Notice>{imageError}</Notice>}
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
              {formatting && source === undefined && <Toolbar editor={editor} />}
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
              {source === undefined && (
                <>
                  <FormattingButton open={formatting} toggle={() => setFormatting(!formatting)} />
                  <Button
                    aria-label="Add a link"
                    title="Add a link"
                    size="xs"
                    variant="outline"
                    onClick={() => setInsert({ value: editor.getAttributes("link").href ?? "" })}
                  >
                    <Link2 />
                  </Button>
                </>
              )}
              <Button
                aria-label="Add an image"
                title="Add an image"
                size="xs"
                variant="outline"
                onClick={() => imageField.current?.click()}
              >
                <ImagePlus />
              </Button>
              <input
                ref={imageField}
                hidden
                type="file"
                aria-label="Image file"
                accept={imageTypes.join()}
                onChange={(e) => {
                  void chooseImage(e.target.files?.[0]);
                  e.target.value = "";
                }}
              />
              <Button
                aria-label="Edit HTML"
                title="Edit HTML"
                aria-pressed={source !== undefined}
                size="xs"
                variant="outline"
                className="aria-pressed:bg-muted"
                onClick={toggleSource}
              >
                <CodeXml />
              </Button>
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
                  formatted: empty ? undefined : message(),
                  button: link,
                  hideHeading,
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
