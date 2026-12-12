"use client";

import { createContext, useContext, useId, useLayoutEffect, useState } from "react";
import { EnvFileSyntaxError, isMaskedValue } from "@repo/core";
import { Textarea } from "@/components/ui/textarea";
import { useI18n, interpolate } from "@/components/i18n-provider";
import { environmentFromText, environmentToText } from "@/lib/environment-text";
import type { EnvironmentVariableRow } from "./types";

/** A deployment wizard can contain several independent app editors. */
export const EnvironmentDraftContext = createContext<((id: string, pending: boolean) => void) | null>(null);

export function useEnvironmentTextDraft(
  rows: EnvironmentVariableRow[],
  apply: (rows: EnvironmentVariableRow[]) => void,
  validate: (rows: EnvironmentVariableRow[]) => string | undefined,
  onPendingChange?: (pending: boolean) => void,
) {
  const { t } = useI18n();
  const copy = t.importProject.environmentVariables.textEditor;
  const id = useId();
  const report = useContext(EnvironmentDraftContext);
  const [draft, setDraft] = useState<{
    session: symbol;
    snapshot: EnvironmentVariableRow[];
    original: string;
    text: string;
  } | null>(null);
  const [error, setError] = useState("");
  const dirty = Boolean(draft && draft.text !== draft.original);

  useLayoutEffect(() => {
    if (!dirty) return;
    report?.(id, true);
    onPendingChange?.(true);
    return () => {
      report?.(id, false);
      onPendingChange?.(false);
    };
  }, [dirty, id, onPendingChange, report]);

  function open(source = rows) {
    try {
      const original = environmentToText(source);
      setDraft({ session: Symbol(), snapshot: source, original, text: original });
      setError("");
    } catch {
      // diagnostics-ignore: Malformed user-entered keys are handled inline.
      setError(copy.invalidRows);
    }
  }

  function cancel() {
    setDraft(null);
    setError("");
  }

  function finish() {
    if (draft && dirty) {
      if (JSON.stringify(draft.snapshot) !== JSON.stringify(rows)) {
        setError(copy.stale);
        return false;
      }
      let next: EnvironmentVariableRow[];
      try {
        next = environmentFromText(draft.text, draft.snapshot);
      } catch (cause) {
        // diagnostics-ignore: Environment values must never enter diagnostics.
        setError(cause instanceof EnvFileSyntaxError
          ? interpolate(copy.invalidLine, { line: String(cause.line) })
          : copy.invalid);
        return false;
      }
      const issue = validate(next);
      if (issue) {
        setError(issue);
        return false;
      }
      apply(next);
    }
    cancel();
    return true;
  }

  function edit(text: string) {
    setDraft(current => current && { ...current, text });
    setError("");
  }

  function appendFile(content: string) {
    setDraft(current => {
      if (!current || current.session !== draft?.session) return current;
      const separator = current.text && !current.text.endsWith("\n") ? "\n" : "";
      return { ...current, text: current.text + separator + content };
    });
  }

  return { draft, dirty, error, open, cancel, finish, edit, appendFile };
}

export function EnvironmentTextEditor({ value, onChange, rows, disabled, error, demoMode }: {
  value: string;
  onChange: (text: string) => void;
  rows: EnvironmentVariableRow[];
  disabled: boolean;
  error: string;
  demoMode: boolean;
}) {
  const { t } = useI18n();
  const copy = t.importProject.environmentVariables.textEditor;
  const id = useId();
  return (
    <div className="space-y-2">
      <Textarea
        autoFocus
        dir="ltr"
        aria-label={copy.title}
        aria-describedby={id + "-hint" + (error ? " " + id + "-error" : "")}
        aria-invalid={Boolean(error)}
        variant="filled"
        value={value}
        placeholder="KEY=value"
        onChange={event => onChange(event.target.value)}
        disabled={disabled}
        spellCheck={false}
        autoComplete="off"
        autoCapitalize="off"
        autoCorrect="off"
        rows={Math.min(16, Math.max(6, value.trimEnd().split("\n").length + 1))}
        className={`min-h-36 font-mono text-sm leading-6 ${demoMode ? "blur-[5px] select-none" : ""}`}
      />
      <p id={id + "-hint"} className="text-xs text-muted-foreground">
        {copy.hint}{rows.some(row => row.preserveValue || isMaskedValue(row.value) || row.removalDisabled) && " " + copy.savedValues}
      </p>
      {error && <p id={id + "-error"} role="alert" className="text-sm text-danger">{error}</p>}
    </div>
  );
}
