import { parseFragment, serialize, type DefaultTreeAdapterMap } from "parse5";
import type { Copy } from "./copy";

/** Translate release prose as text nodes. Code, attributes and URLs retain their source values. */
export function translateHtml(html: string, copy: Copy): string {
  const fragment = parseFragment(html);
  // Keep the walk iterative like parse5's serializer, even for deeply nested release notes.
  const pending: DefaultTreeAdapterMap["node"][] = [fragment];
  while (pending.length > 0) {
    const node = pending.pop()!;
    if ("tagName" in node && ["code", "pre", "script", "style"].includes(node.tagName)) continue;
    if (node.nodeName === "#text" && "value" in node) node.value = copy(node.value);
    if ("childNodes" in node) {
      for (let i = node.childNodes.length - 1; i >= 0; i--) pending.push(node.childNodes[i]);
    }
  }
  return serialize(fragment);
}
