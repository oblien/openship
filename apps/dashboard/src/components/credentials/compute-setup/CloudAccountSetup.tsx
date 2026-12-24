"use client";

import { useEffect, useId, useRef, useState, type ReactNode } from "react";
import { Icon } from "@repo/ui/icons";
import { useI18n } from "@/components/i18n-provider";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { CloudShellCommand, useCloudShellCopy } from "./CloudShellCommand";
import { CloudShellOutputIllustration } from "./CloudShellOutputIllustration";
import type { ConnectionShell } from "./cloud-shell";

export function CloudAccountSetup({
  shell,
  fields,
  showResult,
  onShowResult,
  onOutputChange,
  disabled,
  actions,
  children,
}: {
  shell: ConnectionShell;
  fields: Readonly<Record<string, string>>;
  showResult: boolean;
  onShowResult: () => void;
  onOutputChange: (values: Record<string, string> | undefined) => void;
  disabled: boolean;
  actions?: ReactNode;
  children: ReactNode;
}) {
  const { t } = useI18n();
  const copy = t.servers.compute.setup;
  const id = useId();
  const command = shell.command(fields);
  const { copyState, setCopyState, copyCommand } = useCloudShellCopy(command, disabled);
  const [pasteError, setPasteError] = useState(false);
  const result = useRef<HTMLDivElement>(null);
  const returningFromShell = useRef(false);
  const paste = Boolean(shell.parse);
  function focusResult() {
    result.current?.querySelector("input")?.focus({ preventScroll: true });
  }

  useEffect(() => {
    if (!showResult) return;
    focusResult();
    function onReturn() {
      if (returningFromShell.current) {
        returningFromShell.current = false;
        focusResult();
      }
    }
    window.addEventListener("focus", onReturn);
    return () => window.removeEventListener("focus", onReturn);
  }, [showResult]);

  if (!command)
    return (
      <>
        {children}
        {actions}
      </>
    );

  function importConnection(text: string) {
    const values = shell.parse?.(text);
    setPasteError(Boolean(text) && !values);
    onOutputChange(values);
  }

  const commandPreview = (
    <CloudShellCommand command={command} copied={copyState === "copied"} onCopy={copyCommand} />
  );
  const openShell = (
    <Button asChild variant={showResult ? "ghost" : "secondary"} size="sm">
      <a
        href={disabled ? undefined : shell.url}
        target="_blank"
        rel="noopener noreferrer"
        onClick={() => {
          returningFromShell.current = true;
          if (showResult) focusResult();
          else {
            setCopyState("idle");
            onShowResult();
          }
        }}
      >
        {copy.openShell}
        <Icon name="arrow-up-right" aria-hidden="true" />
      </a>
    </Button>
  );
  const failure = copyState === "failed" && (
    <p role="alert" className="text-xs text-muted-foreground">
      {copy.copyManually}
    </p>
  );
  if (!showResult) {
    return (
      <div className="min-w-0 space-y-6">
        <div className="min-w-0 space-y-3">
          <p className="text-sm font-medium">{copy[shell.intro]}</p>
          <p className="text-sm leading-relaxed text-muted-foreground">
            {copy[shell.instructions]}
          </p>
          {failure}
          {commandPreview}
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {copyState === "failed" ? (
            openShell
          ) : (
            <Button
              type="button"
              size="sm"
              disabled={disabled}
              onClick={async () => {
                if (!(await copyCommand())) return;
                returningFromShell.current = true;
                setCopyState("idle");
                onShowResult();
                window.open(shell.url, "_blank", "noopener,noreferrer");
              }}
            >
              {copy.copyAndOpen}
              <Icon name="arrow-up-right" aria-hidden="true" />
            </Button>
          )}
          <div className="flex flex-wrap items-center gap-1">
            <Button
              type="button"
              size="sm"
              variant="ghost"
              onClick={() => {
                setCopyState("idle");
                onShowResult();
              }}
            >
              {copy.haveOutput}
            </Button>
            {actions}
          </div>
        </div>
      </div>
    );
  }
  return (
    <div className="min-w-0 space-y-4" ref={result}>
      <div className="flex items-center gap-3 sm:gap-4">
        <CloudShellOutputIllustration sample={shell.sample} />
        <div className="min-w-0 space-y-1">
          <p className="text-sm font-medium">{copy.waitForShell}</p>
          <p id={id + "-return"} className="text-sm leading-relaxed text-muted-foreground">
            {paste ? copy.returnJson : copy.returnRole}
          </p>
        </div>
      </div>
      {paste ? (
        <div className="space-y-1.5">
          <label htmlFor={id} className="text-sm font-medium">
            {copy.credentials}
          </label>
          <Input
            id={id}
            type="text"
            dir="ltr"
            className="font-mono"
            variant="filled"
            disabled={disabled}
            autoComplete="off"
            autoCapitalize="none"
            autoCorrect="off"
            spellCheck={false}
            placeholder="{ … }"
            onChange={(event) => importConnection(event.target.value)}
            onPaste={(event) => event.currentTarget.select()}
            aria-invalid={pasteError}
            aria-describedby={pasteError ? id + "-return " + id + "-error" : id + "-return"}
          />
          {pasteError && (
            <p id={id + "-error"} role="alert" className="text-xs text-danger">
              {copy.invalid}
            </p>
          )}
        </div>
      ) : (
        children
      )}
      <div className="flex flex-wrap items-center gap-2">
        <Button
          type="button"
          variant="secondary"
          size="sm"
          disabled={disabled}
          onClick={copyCommand}
        >
          <Icon name={copyState === "copied" ? "check" : "copy"} aria-hidden="true" />
          <span aria-live="polite">
            {copyState === "copied" ? t.settings.common.copied : copy.copyAgain}
          </span>
        </Button>
        <div className="flex flex-wrap items-center gap-1">
          {openShell}
          {actions}
        </div>
      </div>
      {failure}
      {copyState === "failed" && commandPreview}
    </div>
  );
}
