"use client";

import { useEffect, useRef, useState } from "react";
import { copyText } from "@/lib/clipboard";

/** One in-flight clipboard write per card. Only confirm the field and value that were copied. */
export function useDnsRecordCopy(onCopy: (text: string) => void | Promise<void> = copyText) {
  const [copied, setCopied] = useState<{ field: string; text: string } | null>(null);
  const [copyError, setCopyError] = useState(false);
  const [copying, setCopying] = useState(false);
  const activeCopy = useRef<symbol | null>(null);
  const resetTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(
    () => () => {
      activeCopy.current = null;
      clearTimeout(resetTimer.current);
    },
    [],
  );

  const copy = async (text: string, field: string) => {
    // Keep the focused copy button in the keyboard tab order while waiting.
    // aria-disabled communicates the busy state; this guard blocks activation.
    if (!text || activeCopy.current) return;
    const attempt = Symbol();
    activeCopy.current = attempt;
    clearTimeout(resetTimer.current);
    setCopied(null);
    setCopyError(false);
    setCopying(true);
    try {
      await onCopy(text);
      if (activeCopy.current !== attempt) return;
      setCopied({ field, text });
      resetTimer.current = setTimeout(() => setCopied(null), 1600);
    } catch {
      // diagnostics-ignore: Clipboard denial is communicated by the inline status.
      if (activeCopy.current === attempt) setCopyError(true);
    } finally {
      if (activeCopy.current === attempt) {
        activeCopy.current = null;
        setCopying(false);
      }
    }
  };
  const isCopied = (field: string, text: string) => copied?.field === field && copied.text === text;

  return { copy, copying, copyError, isCopied };
}
