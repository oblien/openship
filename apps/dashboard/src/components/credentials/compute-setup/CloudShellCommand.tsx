import { useState, useEffect } from "react";
import { copyText } from "@/lib/clipboard";
import { Icon } from "@repo/ui/icons";
import { useI18n } from "@/components/i18n-provider";
import { Button } from "@/components/ui/button";

export function useCloudShellCopy(command: string | undefined, disabled = false) {
  const [copyState, setCopyState] = useState<"idle" | "copied" | "failed">("idle");
  useEffect(() => {
    if (copyState !== "copied") return;
    const timer = window.setTimeout(() => setCopyState("idle"), 2000);
    return () => window.clearTimeout(timer);
  }, [copyState]);
  async function copyCommand() {
    if (!command || disabled) return false;
    try {
      await copyText(command);
      setCopyState("copied");
      return true;
    } catch {
      // diagnostics-ignore: Clipboard access is optional. The control switches to manual copy.
      setCopyState("failed");
      return false;
    }
  }
  return { copyState, setCopyState, copyCommand };
}

export function CloudShellCommand({
  command,
  copied,
  onCopy,
  language = "Bash",
}: {
  command: string;
  copied: boolean;
  onCopy: () => void;
  language?: "Bash" | "JSON";
}) {
  const { t } = useI18n();
  // Tint leading commands, assignments and template keys, retaining the original whitespace.
  const parts = command.split(/(^[ \t]*(?:"[^"\n]+"(?=:)|[a-zA-Z_][\w-]*(?=[ \t=]|$)))/gm);
  return (
    <div className="min-w-0 overflow-hidden rounded-xl bg-background">
      <div className="flex items-center justify-between border-b border-border/50 px-3 py-1">
        <span className="inline-flex items-center gap-2 font-mono text-xs text-muted-foreground">
          <Icon name="terminal" className="size-3.5" aria-hidden="true" />
          {language}
        </span>
        <Button type="button" size="sm" variant="ghost" onClick={onCopy}>
          <Icon name={copied ? "check" : "copy"} aria-hidden="true" />
          <span aria-live="polite">
            {copied ? t.settings.common.copied : t.settings.common.copy}
          </span>
        </Button>
      </div>
      <pre
        dir="ltr"
        tabIndex={0}
        aria-label={language}
        className="max-h-36 select-all overflow-auto px-3 py-2.5 text-left font-mono text-xs leading-5 text-foreground"
      >
        <code>
          {parts.map((part, index) =>
            index % 2 ? (
              <span key={index} className="text-info">
                {part}
              </span>
            ) : (
              part
            ),
          )}
        </code>
      </pre>
    </div>
  );
}
