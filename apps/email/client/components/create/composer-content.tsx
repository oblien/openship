import { useMemo, useRef, useState } from "react";
import { generateJSON, useEditorState } from "@tiptap/react";
import { CodeXml, Eye, ImagePlus, Link2, Pencil, X } from "lucide-react";
import { ComposerPreview } from "./composer-preview";
import { Button } from "@/components/ui/button";
import useComposeEditor from "@/hooks/use-compose-editor";
import { inlineImageTypes, readInlineImage } from "@/lib/image-compression";
import {
  composeMarkup,
  designSizeError,
  detachImages,
  maxDesignLength,
  resolveDesign,
} from "../../../server/src/lib/compose-content";
import { escapeHtml } from "../../../server/src/lib/escape-html";
import { ComposerBody, FormattingButton } from "./composer-layout";
import { Toolbar } from "./toolbar";

/** Email layouts use markup that the visual composer would remove, such as linked or sized images. */
const isDesign = (html: string) =>
  /<(?:table|div|center)\b|<(?!(?:span|mark)\b)[a-z]\w*\b[^>]*\sstyle="|<img\b[^>]*\s(?:width|height)=|<a\b[^>]*>\s*<img\b/i.test(
    html,
  );

type Options = Omit<Parameters<typeof useComposeEditor>[0], "initialValue"> & {
  initialValue?: string;
  maxLength?: number;
  className?: string;
  allowDesign?: boolean;
  externalPreview?: boolean;
};

/** Both compose surfaces own their envelopes and send actions. Keep one editable
 * body and use its active representation for drafts, previews and delivery. */
export function useComposerContent({
  initialValue,
  maxLength = maxDesignLength,
  className,
  allowDesign = true,
  externalPreview = false,
  ...options
}: Options) {
  const [original] = useState(() =>
    initialValue && isDesign(initialValue) ? detachImages(composeMarkup(initialValue)) : undefined,
  );
  const [source, setSource] = useState(original?.html);
  const [sourceImages, setSourceImages] = useState(original?.images ?? []);
  const converted = useRef<string | undefined>(undefined);
  const sourceField = useRef<HTMLTextAreaElement>(null);
  const imageField = useRef<HTMLInputElement>(null);
  const [insert, setInsert] = useState<{ image?: string; value: string }>();
  const [imageError, setImageError] = useState<string>();
  const [formatting, setFormatting] = useState(false);
  const [preview, setPreview] = useState(false);
  const editor = useComposeEditor({
    ...options,
    initialValue: original ? undefined : initialValue,
    autofocus: !original && options.autofocus,
  });
  const [initialDoc] = useState(() => editor.state.doc);
  // Avoid serializing a complete draft on every cursor movement.
  const composed = useEditorState({
    editor,
    selector: ({ editor }) => {
      const doc = editor.state.doc;
      let text = editor.getText();
      const images = new Set<string>();
      let imageLength = 0;
      doc.descendants((node) => {
        if (node.type.name !== "image") return;
        const { src, alt } = node.attrs;
        if (alt) text += " " + alt;
        if (typeof src === "string" && src.startsWith("data:")) {
          images.add(src);
          imageLength += src.length;
        }
      });
      return {
        changed: !doc.eq(initialDoc),
        text,
        images: [...images],
        error: imageLength + text.length > maxLength ? designSizeError : undefined,
      };
    },
  });
  const design = useMemo(() => {
    if (source === undefined) return;
    const { html = "", error } = resolveDesign(source, sourceImages, maxLength);
    // A template is inert. Measuring a draft must not fetch hosted images.
    const template = document.createElement("template");
    template.innerHTML = html;
    for (const img of template.content.querySelectorAll("img"))
      img.replaceWith(" " + img.alt + " ");
    return {
      html,
      error,
      text: template.content.textContent ?? "",
      images: detachImages(html).images,
    };
  }, [source, sourceImages, maxLength]);

  const { text, images, error } = design ?? composed;
  const getHtml = () => design?.html ?? editor.getHTML();

  function updateSource(value: string) {
    setSource(value);
    options.onLengthChange?.(value.length);
  }

  function toggleSource() {
    setInsert(undefined);
    setImageError(undefined);
    if (!design) {
      const { html, images } = detachImages(composeMarkup(editor.getHTML()));
      converted.current = editor.isEmpty ? "" : html;
      setSourceImages(images);
      setSource(converted.current);
      return;
    }
    // Opening and closing HTML without an edit must preserve rich text and its undo stack.
    if (source !== converted.current) {
      if (design.error) return;
      if (
        isDesign(design.html) &&
        !window.confirm(
          "Switching to rich text removes tables and custom styles. Convert this design?",
        )
      )
        return;
      editor.commands.setContent(
        generateJSON(design.html, editor.extensionManager.extensions),
        true,
      );
    }
    setSource(undefined);
    setSourceImages([]);
  }

  async function chooseImage(file?: File) {
    setImageError(undefined);
    if (!file) return;
    try {
      setInsert({
        image: await readInlineImage(file),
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
      const n = known < 0 ? images.length : known + 1;
      const safeAlt = escapeHtml(alt);
      const at = sourceField.current?.selectionStart ?? source.length;
      const tag = `<img src="cid:image-${n}" alt="${safeAlt}" style="display:block;max-width:100%;height:auto">`;
      setSourceImages(images);
      updateSource(
        source.slice(0, at) + tag + source.slice(sourceField.current?.selectionEnd ?? at),
      );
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

  const body = (
    <>
      {source === undefined ? (
        <ComposerBody editor={editor} className={className} />
      ) : (
        <textarea
          ref={sourceField}
          aria-label="Email HTML"
          rows={14}
          spellCheck={false}
          placeholder="Paste your email HTML…"
          value={source}
          readOnly={options.isReadOnly}
          onChange={(e) => updateSource(e.target.value)}
          onKeyDown={(e) => {
            if ((e.ctrlKey || e.metaKey) && e.key === "Enter" && options.onModEnter) {
              e.preventDefault();
              options.onModEnter({ editor });
            }
          }}
          className="min-h-24 flex-auto resize-none bg-white p-3 font-mono text-xs leading-5 outline-none dark:bg-[#202020]"
        />
      )}
      {insert && (
        <form
          className="flex shrink-0 items-center gap-2 border-t px-3 py-2.5"
          onSubmit={(e) => {
            e.preventDefault();
            e.stopPropagation();
            confirmInsert();
          }}
        >
          {insert.image && (
            <img src={insert.image} alt="" className="size-10 rounded-lg object-cover" />
          )}
          <input
            autoFocus
            aria-label={insert.image ? "Image description" : "Link address"}
            className="h-9 min-w-0 flex-1 rounded-lg border bg-transparent px-3 text-sm"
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
      {(error || imageError) && (
        <p role="alert" className="px-3 py-2 text-xs text-destructive">
          {error || imageError}
        </p>
      )}
      {(formatting || design) && (
        <div className="shrink-0 space-y-1 bg-white px-3 py-2 dark:bg-[#202020]">
          {!design && <Toolbar editor={editor} />}
          <div className="flex flex-wrap items-center gap-1">
            {!design && (
              <Button
                type="button"
                size="xs"
                variant="ghost"
                onClick={() => setInsert({ value: editor.getAttributes("link").href ?? "" })}
              >
                <Link2 /> Link
              </Button>
            )}
            <Button
              type="button"
              size="xs"
              variant="ghost"
              disabled={options.isReadOnly}
              onClick={() => imageField.current?.click()}
            >
              <ImagePlus /> Image
            </Button>
            <input
              ref={imageField}
              hidden
              type="file"
              aria-label="Image file"
              accept={inlineImageTypes.join(",")}
              onChange={(e) => {
                void chooseImage(e.target.files?.[0]);
                e.target.value = "";
              }}
            />
            {design && !externalPreview && (
              <Button
                type="button"
                size="xs"
                variant="ghost"
                disabled={!!design.error}
                onClick={() => {
                  setInsert(undefined);
                  setPreview(true);
                }}
              >
                <Eye /> Preview
              </Button>
            )}
            {preview && design && (
              <ComposerPreview html={design.html} onClose={() => setPreview(false)} />
            )}
            {allowDesign && (
              <Button
                type="button"
                size="xs"
                variant="ghost"
                disabled={!!error && (!design || source !== converted.current)}
                className="ml-auto"
                onClick={toggleSource}
              >
                {design ? (
                  <>
                    <Pencil /> Rich text
                  </>
                ) : (
                  <>
                    <CodeXml /> Edit HTML
                  </>
                )}
              </Button>
            )}
          </div>
        </div>
      )}
    </>
  );

  return {
    editor,
    body,
    getHtml,
    text,
    images,
    isDesign: !!design,
    hasContent: design ? !!source?.trim() : !editor.isEmpty,
    error,
    changed:
      composed.changed ||
      (original ? source !== original.html : source !== undefined && source !== converted.current),
    previewOpen: preview,
    formattingButton: !design && (
      <FormattingButton
        open={formatting}
        toggle={() => {
          setInsert(undefined);
          setFormatting(!formatting);
        }}
      />
    ),
  };
}
