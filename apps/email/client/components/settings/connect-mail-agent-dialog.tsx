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
      className="size-9 shrink-0 rounded-full bg-foreground/5 text-muted-foreground hover:bg-foreground/10 hover:text-foreground"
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
    <div className="grid min-w-0 grid-cols-[minmax(0,1fr)_auto] items-center gap-x-3 gap-y-1 rounded-[20px] bg-white pb-3 pt-2 ps-4 pe-3 @xs:pt-3 dark:bg-black/25">
      <p className="text-xs font-medium text-muted-foreground">Server URL</p>
      <code
        className="col-span-2 row-start-2 select-all text-xs [overflow-wrap:anywhere] @xs:col-span-1 @xs:text-[13px]"
        dir="ltr"
      >
        {url}
      </code>
      <div className="col-start-2 row-start-1 @xs:row-span-2">
        <CopyButton value={url} label="Copy server URL" />
      </div>
    </div>
  );
}

export function BrowserSetup({ url }: { url: string }) {
  const [id, select] = useState<Client>("claude");
  const setup = agentSetup(id, url);
  return (
    <div className="space-y-5">
      <fieldset className="min-w-0">
        <legend className="mb-2.5 text-[13px] font-medium">Choose your client</legend>
        <div className="grid grid-cols-2 gap-1.5 @2xl:grid-cols-4">
          {clients.map((client) => (
            <button
              type="button"
              key={client.id}
              aria-pressed={id === client.id}
              onClick={() => select(client.id)}
              className="flex cursor-pointer items-center gap-2 rounded-2xl px-2 py-3 text-start text-xs text-muted-foreground transition-colors hover:bg-foreground/5 hover:text-foreground aria-pressed:bg-[#dbe5ff] aria-pressed:font-medium aria-pressed:text-[#243d76] @xs:px-3 @xs:text-[13px] dark:aria-pressed:bg-[#394462] dark:aria-pressed:text-[#e3ebff]"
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
      </fieldset>
      <div key={id} className="space-y-3" aria-live="polite">
        <p className="break-words text-[13px] leading-relaxed">{setup.hint}</p>
        <div className="flex min-w-0 items-start gap-2 rounded-[20px] bg-white py-2.5 ps-4 pe-2.5 text-[#274382] dark:bg-[#18191d] dark:text-[#c6d7ff]">
          <pre
            className="min-w-0 flex-1 select-all whitespace-pre-wrap [overflow-wrap:anywhere] py-2 text-xs leading-5"
            dir="ltr"
          >
            {setup.code}
          </pre>
          <CopyButton value={setup.code} label="Copy setup instructions" />
        </div>
        {setup.install && (
          <Button asChild variant="secondary" size="sm" className="rounded-full">
            <a href={setup.install}>
              Add to Cursor <MailIcon name="arrow-up-right" />
            </a>
          </Button>
        )}
        <p className="flex items-start gap-2 text-xs leading-relaxed text-muted-foreground">
          <MailIcon name="shield-check" className="mt-0.5" />
          Choose permissions when you sign in. To send directly, enable Send email without approval.
        </p>
      </div>
    </div>
  );
}

export function ConnectMailAgentDialog({
  mailboxId,
  email,
  replacement,
  onClose,
  onConnected,
}: {
  mailboxId: string;
  email: string;
  replacement?: { token: string; expiresAt: number };
  onClose: () => void;
  onConnected: () => void;
}) {
  const client = useTRPCClient();
  const [name, setName] = useState("");
  const [scopes, setScopes] = useState<Scope[]>(["mail:read"]);
  const [days, setDays] = useState(30);
  const [token, setToken] = useState(replacement?.token ?? "");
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
        className="mail-settings max-h-[calc(100dvh-2rem)] w-[calc(100%-2rem)] overflow-y-auto rounded-[28px] border-0 p-5 sm:p-6 [&_button]:rounded-full"
      >
        <DialogHeader className="gap-1 pe-8 text-start">
          <DialogTitle className="flex items-center gap-2 text-lg font-medium">
            <MailIcon name="key" className="size-5 text-[#4261a5] dark:text-[#c6d7ff]" />
            {token ? "Save your token" : "Create an MCP token"}
          </DialogTitle>
          <DialogDescription className="break-words text-[13px] leading-relaxed">
            {replacement
              ? "Update your MCP client with this token. The old token has stopped working. Copy the new one before closing."
              : token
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
          <div className="@container mt-5 space-y-5">
            <ServerUrl url={url} />
            <div className="space-y-2">
              <p className="text-[13px] font-medium">Access token</p>
              <div className="flex min-w-0 items-center gap-1 rounded-2xl bg-muted/60 p-1.5">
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
              {replacement
                ? " Expires " + new Date(replacement.expiresAt).toLocaleString() + "."
                : " Expires in " + days + (days === 1 ? " day." : " days.")}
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
