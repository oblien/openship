import { useRef, useState } from "react";
import { toast } from "sonner";
import { useTRPCClient } from "@/providers/query-provider";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogDescription,
  DialogClose,
} from "@/components/ui/dialog";
import { MailIcon } from "@/components/icons/mail-icons";
import { X } from "@/components/icons/icons";
import { AccessFields } from "./agent-access";
import { getBackendUrl } from "@/lib/backend-url";
import { agentSetup, clients, secureEndpoint, type Client, type Scope } from "@/lib/agent-setup";

function CopyButton({ value, label }: { value: string; label: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <Button
      type="button"
      title={label}
      aria-label={copied ? "Copied" : label}
      variant="ghost"
      size="icon"
      className="size-8 shrink-0 rounded-lg"
      onClick={async () => {
        try {
          await navigator.clipboard.writeText(value);
          setCopied(true);
          setTimeout(() => setCopied(false), 1800);
        } catch {
          toast.error("Clipboard unavailable. Select and copy the text.");
        }
      }}
    >
      <MailIcon name={copied ? "check" : "copy"} />
    </Button>
  );
}

export function ServerUrl({ url }: { url: string }) {
  return (
    <div className="flex min-w-0 items-center gap-2 rounded-xl bg-muted/60 py-1.5 ps-3 pe-1.5">
      <MailIcon name="connect" className="text-muted-foreground" />
      <code className="min-w-0 flex-1 select-all break-all text-xs" dir="ltr">
        {url}
      </code>
      <CopyButton value={url} label="Copy server URL" />
    </div>
  );
}

export function BrowserSetup({ url }: { url: string }) {
  const [id, select] = useState<Client>("claude");
  const setup = agentSetup(id, url);
  return (
    <div className="space-y-4">
      <div
        className="grid grid-cols-2 gap-1.5 @xl:grid-cols-4"
        role="group"
        aria-label="Choose an MCP client"
      >
        {clients.map((client) => (
          <button
            type="button"
            key={client.id}
            aria-pressed={id === client.id}
            onClick={() => select(client.id)}
            className="flex cursor-pointer items-center gap-2 rounded-xl px-2.5 py-3 text-left text-[13px] text-muted-foreground hover:bg-muted/60 aria-pressed:bg-muted aria-pressed:text-foreground aria-pressed:ring-1 aria-pressed:ring-inset aria-pressed:ring-foreground/20"
          >
            {client.icon === "claude" || client.icon === "openai" ? (
              <img
                alt=""
                src={"/" + client.icon + ".png"}
                className={
                  "size-5 shrink-0 object-contain " +
                  (client.icon === "openai" ? "dark:invert" : "")
                }
              />
            ) : (
              <MailIcon name={client.icon} className="size-5 text-foreground" />
            )}
            {client.name}
          </button>
        ))}
      </div>
      <div key={id} className="space-y-2.5" aria-live="polite">
        <p className="break-words text-[13px]">{setup.hint}</p>
        <div className="flex min-w-0 items-start gap-2 rounded-xl bg-muted/60 p-2">
          <pre
            className="min-w-0 flex-1 select-all whitespace-pre-wrap [overflow-wrap:anywhere] px-2 py-1.5 text-xs leading-5"
            dir="ltr"
          >
            {setup.code}
          </pre>
          <CopyButton value={setup.code} label="Copy setup instructions" />
        </div>
        {setup.install && (
          <Button asChild variant="secondary" size="sm">
            <a href={setup.install}>
              Add to Cursor <MailIcon name="arrow-up-right" />
            </a>
          </Button>
        )}
        <p className="text-[13px] leading-relaxed text-muted-foreground">
          On first connection, sign in to webmail and choose what the agent can do.
        </p>
      </div>
    </div>
  );
}

export function ConnectMailAgentDialog({
  mailboxId,
  email,
  onClose,
  onConnected,
}: {
  mailboxId: string;
  email: string;
  onClose: () => void;
  onConnected: () => void;
}) {
  const client = useTRPCClient();
  const [name, setName] = useState("");
  const [scopes, setScopes] = useState<Scope[]>(["mail:read"]);
  const [days, setDays] = useState(30);
  const [token, setToken] = useState("");
  const [show, setShow] = useState(false);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");
  const lock = useRef(false);
  const url = getBackendUrl() + "/mcp";
  const secure = secureEndpoint(getBackendUrl());
  // One-time credentials live only in this mounted dialog, outside the query/mutation caches.
  async function create() {
    if (lock.current || !name.trim() || !scopes.length || !secure) return;
    lock.current = true;
    setPending(true);
    setError("");
    try {
      const result = await client.mailAgents.create.mutate({
        mailboxId,
        name: name.trim(),
        scopes,
        expiresInDays: days,
      });
      setToken(result.token);
      onConnected();
    } catch (e) {
      setError(e instanceof Error ? e.message : "Could not create this token.");
      lock.current = false;
    } finally {
      setPending(false);
    }
  }
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !pending) onClose();
      }}
    >
      <DialogContent
        showOverlay
        className="mail-settings max-h-[calc(100dvh-2rem)] w-[calc(100%-2rem)] overflow-y-auto rounded-2xl border-0 p-5 sm:p-6"
      >
        <DialogHeader className="gap-1 pe-8 text-start">
          <DialogTitle className="flex items-center gap-2 text-lg font-medium">
            <MailIcon name="key" className="size-5" />
            {token ? "Save your token" : "Create an MCP token"}
          </DialogTitle>
          <DialogDescription className="break-words text-[13px] leading-relaxed">
            {token
              ? "Copy it now. You won’t see it again after closing."
              : "Only for " + email + ". Access continues after you sign out."}
          </DialogDescription>
        </DialogHeader>
        <DialogClose asChild>
          <Button
            type="button"
            size="icon"
            variant="ghost"
            className="absolute end-3 top-3 size-8"
            disabled={pending}
            aria-label="Close"
          >
            <X className="fill-current" />
          </Button>
        </DialogClose>
        {token ? (
          <div className="mt-5 space-y-5">
            <div className="space-y-2">
              <p className="text-[13px] font-medium">Server URL</p>
              <ServerUrl url={url} />
            </div>
            <div className="space-y-2">
              <p className="text-[13px] font-medium">Access token</p>
              <div className="flex min-w-0 items-center gap-1 rounded-xl bg-muted/60 p-1.5">
                <code className="min-w-0 flex-1 select-all break-all ps-2 text-xs" dir="ltr">
                  {show ? token : "••••••••••••••••"}
                </code>
                <Button variant="ghost" size="xs" onClick={() => setShow(!show)}>
                  {show ? "Hide" : "Show"}
                </Button>
                <CopyButton label="Copy access token" value={token} />
              </div>
              <div className="flex flex-wrap gap-x-4 gap-y-1">
                {[
                  ["Authorization header", "Bearer " + token],
                  [
                    "MCP JSON",
                    JSON.stringify(
                      {
                        mcpServers: {
                          openship_mail: { url, headers: { Authorization: "Bearer " + token } },
                        },
                      },
                      null,
                      2,
                    ),
                  ],
                ].map(([label, value]) => (
                  <div key={label} className="flex items-center gap-1 text-xs">
                    {label}
                    <CopyButton label={"Copy " + label} value={value!} />
                  </div>
                ))}
              </div>
            </div>
            <p className="text-xs leading-relaxed text-muted-foreground">
              Both formats contain the secret. Keep it out of chats, URLs and source control.
              Expires in {days} {days === 1 ? "day" : "days"}.
            </p>
            <Button className="w-full" onClick={onClose}>
              Done
            </Button>
          </div>
        ) : (
          <form
            className="mt-5 space-y-5"
            onSubmit={(e) => {
              e.preventDefault();
              void create();
            }}
          >
            <label className="block space-y-2 text-[13px]">
              <span className="block">Connection name</span>
              <Input
                required
                autoFocus
                maxLength={80}
                value={name}
                onChange={(e) => setName(e.target.value)}
                placeholder="My desktop agent"
              />
            </label>
            <AccessFields scopes={scopes} setScopes={setScopes} days={days} setDays={setDays} />
            {(error || !secure) && (
              <p role="alert" className="text-[13px] text-destructive">
                {error || "Open webmail over HTTPS to create a token."}
              </p>
            )}
            <div className="flex justify-end gap-2">
              <Button variant="ghost" type="button" disabled={pending} onClick={onClose}>
                Cancel
              </Button>
              <Button type="submit" disabled={pending || !name.trim() || !scopes.length || !secure}>
                {pending ? "Creating…" : "Create token"}
              </Button>
            </div>
          </form>
        )}
      </DialogContent>
    </Dialog>
  );
}
