import { createElement } from "react";
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import { EditorContent } from "@tiptap/react";
import useComposeEditor from "../../hooks/use-compose-editor";
import { Editor } from "@tiptap/core";
import { Schema } from "@tiptap/pm/model";
import { EditorState } from "@tiptap/pm/state";
import { EditorView } from "@tiptap/pm/view";
import { defaultExtensions } from "../../components/create/extensions";

Object.assign(window, {
  editorCheck: () => {
    const element = document.createElement("div");
    document.body.append(element);
    const editor = new Editor({
      element,
      extensions: defaultExtensions,
      content: "<p>Release notes</p>",
    });
    try {
      editor.commands.selectAll();
      editor.commands.insertContent("Updated");
      if (editor.getText() !== "Updated") throw new Error("Composer edit failed");
      editor.commands.undo();
      if (editor.getText() !== "Release notes") throw new Error("Composer history failed");
      editor.commands.redo();
      editor.commands.selectAll();
      editor.commands.setBold();
      if (!editor.getHTML().includes("<strong>Updated</strong>"))
        throw new Error("Composer mark serialization failed");
      editor.commands.setContent('<p><a href="javascript:alert(1)">Unsafe link</a></p><p>Safe</p>');
      if (editor.getHTML().includes("javascript:") || !editor.getText().includes("Safe"))
        throw new Error("Composer link validation failed");
    } finally {
      editor.destroy();
    }
    const composer = document.createElement("div");
    document.body.append(composer);
    const root = createRoot(composer);
    let sentAs: string | undefined;
    function Composer({ name }: { name: string }) {
      const editor = useComposeEditor({
        initialValue: '<p>Saved draft</p><img src="data:image/gif;base64,R0lGODlhAQABAAAAACw=" alt="Banner">',
        onModEnter: () => { sentAs = name; return true; },
      });
      return createElement(EditorContent, { editor });
    }
    try {
      flushSync(() => root.render(createElement(Composer, { name: "" })));
      flushSync(() => root.render(createElement(Composer, { name: "Osama from OpenShip" })));
      if (!composer.querySelector('img[alt="Banner"]')) throw new Error("Saved draft lost its image");
      const mac = /Mac/.test(navigator.platform);
      composer.querySelector('[contenteditable="true"]')!.dispatchEvent(new KeyboardEvent("keydown", {
        key: "Enter", code: "Enter", metaKey: mac, ctrlKey: !mac, bubbles: true, cancelable: true,
      }));
      if (sentAs !== "Osama from OpenShip") throw new Error("Send shortcut lost the edited sender name");
    } finally {
      flushSync(() => root.unmount());
      composer.remove();
    }
    const schema = new Schema({
      nodes: {
        doc: { content: "block+" },
        paragraph: {
          group: "block",
          content: "text*",
          toDOM: () => ["p", 0],
          parseDOM: [{ tag: "p" }],
        },
        blockquote: {
          group: "block",
          content: "block+",
          attrs: { level: { default: 0, validate: "number" } },
          toDOM: (node) => ["blockquote", { "data-level": node.attrs.level }, 0],
        },
        text: {},
      },
    });
    const view = new EditorView(document.createElement("div"), {
      state: EditorState.create({ schema }),
      transformPasted: (slice) => {
        slice.content.descendants((node) => {
          if (node.type.name === "blockquote" && typeof node.attrs.level !== "number")
            throw new Error("Invalid clipboard context bypassed its attribute validator");
        });
        return slice;
      },
    });
    try {
      const context = JSON.stringify(["blockquote", { level: { unexpected: true } }]).replaceAll(
        '"',
        "&quot;",
      );
      view.pasteHTML(`<p data-pm-slice="0 0 ${context}">Pasted text</p>`);
      if (view.state.doc.textContent !== "Pasted text")
        throw new Error("Valid pasted content was lost");
      view.state.doc.descendants((node) => {
        if (node.type.name === "blockquote" && typeof node.attrs.level !== "number")
          throw new Error("Invalid clipboard context bypassed its attribute validator");
      });
    } finally {
      view.destroy();
    }
  },
});
