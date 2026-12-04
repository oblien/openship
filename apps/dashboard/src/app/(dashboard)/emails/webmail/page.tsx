"use client";

import { reportCaughtError as observeCaughtError } from "@repo/core/diagnostics";
import { Icon as UiIcon } from "@repo/ui/icons";

/**
 * /emails/webmail — the rail's Webmail entry, and nothing more than a signpost.
 *
 * Webmail (Zero) ships as an ORDINARY catalog app through the standard deploy
 * pipeline (the `webmail` template, installed by
 * `apps/api/src/modules/mail/webmail/webmail-install.service.ts`), so there is
 * deliberately no webmail admin panel here: logs, redeploy, domains, env and
 * delete all already exist in the projects UI, and the install already exists at
 * /deploy/mail. This route only answers the question the rail can't, then gets
 * out of the way:
 *
 *   ambiguous (2+ mail servers, no ?serverId=) → ask which mail domain
 *   project exists                             → /projects/<id>   (the projects UI)
 *   no project                                 → install offer    (→ /deploy/mail)
 *
 * "Installed on the box but no project row" (adopted server, rebuilt openship DB)
 * is NOT a fourth state: there is nothing here to manage, so it lands on the same
 * install offer — deploying stands up the catalog app on its own volume, and the
 * mail server's link is re-stamped to it. The dead-end card that used to render
 * there told the operator what was wrong and gave them no way out.
 *
 * The resolve happens here rather than in the rail so the sidebar doesn't have to
 * carry a status fetch on every page in mail view; the cost is paid only when
 * someone actually clicks Webmail.
 */

import { useEffect, useMemo, useState } from "react";
import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
import { PageContainer } from "@/components/ui/PageContainer";
import { Skeleton } from "../_components/admin/_shared/skeleton";
import { interpolate, useI18n } from "@/components/i18n-provider";
import { mailApi } from "@/lib/api";
import { needsMailServerChoice, pickActiveMailServer } from "@/lib/mail-active-server";
import { usePlatform } from "@/context/PlatformContext";
import { canManageMailServers } from "@/lib/mail-availability";
import { WebmailIllustration } from "../_components/webmail-illustration";
import { CloudMailClient } from "../_components/cloud-mail-client";

type MailServerRow = Awaited<
  ReturnType<typeof mailApi.listMailServers>
>["servers"][number];

type WebmailView =
  | { kind: "loading" }
  /** No mail server registered at all — webmail has nothing to sign in to. */
  | { kind: "no-server" }
  /** 2+ installed mail servers and no hint: which domain's webmail? */
  | { kind: "choose"; servers: MailServerRow[] }
  /** The mail server itself isn't finished — webmail would have no backend. */
  | { kind: "incomplete"; server: MailServerRow }
  | { kind: "opening"; projectId: string }
  /**
   * No project to manage. `runningUrl` is set when the box says webmail IS live
   * (adopted / deployed outside this instance) — installing adopts it, so the
   * offer stands either way and the live URL is offered alongside, not instead.
   */
  | { kind: "install"; server: MailServerRow; runningUrl: string | null; runningHost: string };

export default function WebmailPage() {
  const platform = usePlatform();
  if (!canManageMailServers(platform)) return <CloudMailClient />;
  return <WebmailInner />;
}

function WebmailInner() {
  const searchParams = useSearchParams();
  const router = useRouter();
  const { t } = useI18n();
  const tw = t.emailsAdmin.webmail;
  const hintedServerId = searchParams.get("serverId");
  const [view, setView] = useState<WebmailView>({ kind: "loading" });

  useEffect(() => {
    let cancelled = false;
    (async () => {
      // Always listed, even with a ?serverId= in hand: it's a plain DB read (no
      // SSH), it's what proves the hint names a server this instance still knows,
      // and it's the difference between asking which domain and guessing.
      const servers = await mailApi
        .listMailServers()
        .then((r) => r.servers)
        .catch((diagnosticFailure) => { observeCaughtError(diagnosticFailure, "dashboard/app/(dashboard)/emails/webmail/page"); return [] as MailServerRow[]; });
      if (cancelled) return;

      if (servers.length === 0) {
        setView({ kind: "no-server" });
        return;
      }
      if (needsMailServerChoice(servers, hintedServerId)) {
        setView({ kind: "choose", servers });
        return;
      }
      // Same rule the rail scopes by, so clicking Webmail can't land on a
      // different server than the one named above it in the sidebar.
      const server = pickActiveMailServer(servers, hintedServerId);
      if (!server) {
        setView({ kind: "no-server" });
        return;
      }
      if (!server.completed) {
        setView({ kind: "incomplete", server });
        return;
      }

      // A failed read returns the "no install" shape (the API swallows an
      // unreachable box), so this falls through to the install offer — the same
      // thing the overview tab's webmail CTA does on an unreachable server.
      const status = await mailApi.getStatus(server.id).catch((diagnosticFailure) => { observeCaughtError(diagnosticFailure, "dashboard/app/(dashboard)/emails/webmail/page"); return null; });
      if (cancelled) return;
      const webmail = status?.webmail;

      // Deliberately NOT gated on `installed`: an interrupted deploy leaves a
      // project whose build logs are the whole reason to go there.
      if (webmail?.projectId) {
        setView({ kind: "opening", projectId: webmail.projectId });
        return;
      }
      setView({
        kind: "install",
        server,
        runningUrl: webmail?.installed ? webmail.url || null : null,
        runningHost: webmail?.hostname ?? "",
      });
    })();
    return () => {
      cancelled = true;
    };
  }, [hintedServerId]);

  // `replace`, not `push`: this route is a signpost, so Back should go wherever
  // the operator came from rather than bounce off it again.
  useEffect(() => {
    if (view.kind === "opening") router.replace(`/projects/${view.projectId}`);
  }, [view, router]);

  const label = (s: MailServerRow) => s.domain || s.name;

  return (
    <PageContainer>
      <div className="mb-6">
        <h1 className="text-2xl font-bold tracking-tight text-foreground">{tw.title}</h1>
        <p className="mt-1 text-sm text-muted-foreground">{tw.subtitle}</p>
      </div>

      {view.kind === "loading" && (
        <div className="rounded-2xl border border-border/50 bg-card px-6 py-12">
          <div className="mx-auto max-w-sm space-y-3 text-center">
            <Skeleton className="mx-auto h-32 w-48 rounded-2xl" />
            <Skeleton className="mx-auto h-5 w-44" />
            <Skeleton className="mx-auto h-3 w-72 max-w-full" />
          </div>
        </div>
      )}

      {/* Redirecting to the project — a spinner, not an empty state: there is
          nothing here to act on and the URL is already changing. */}
      {view.kind === "opening" && (
        <div className="flex items-center justify-center gap-2 rounded-2xl border border-border/50 bg-card px-6 py-12 text-sm text-muted-foreground">
          <UiIcon name="spinner" className="size-4 animate-spin" />
          {tw.opening}
        </div>
      )}

      {view.kind === "no-server" && (
        <Offer
          title={tw.noServerTitle}
          body={tw.noServerBody}
          action={
            <Link href="/emails" className={primaryButtonClass}>
              <UiIcon name="mail-plus" className="size-4" />
              {t.dashboard.nav.mailSetup}
            </Link>
          }
        />
      )}

      {view.kind === "incomplete" && (
        <Offer
          title={tw.incompleteTitle}
          body={interpolate(tw.incompleteBody, { server: label(view.server) })}
          action={
            <Link
              href={`/emails?serverId=${encodeURIComponent(view.server.id)}`}
              className={primaryButtonClass}
            >
              {tw.incompleteAction}
              <UiIcon name="chevron-right" className="size-4 rtl:rotate-180" />
            </Link>
          }
        />
      )}

      {view.kind === "install" && (
        <Offer
          // Same action either way, but "isn't installed" over a webmail the
          // operator can click through to is simply false.
          title={view.runningUrl ? tw.adoptTitle : tw.installTitle}
          body={tw.installBody}
          action={
            <Link
              href={`/deploy/mail?serverId=${encodeURIComponent(view.server.id)}`}
              className={primaryButtonClass}
            >
              <UiIcon name="upload" className="size-4" />
              {t.emailsAdmin.overview.deployWebmail}
            </Link>
          }
          note={
            view.runningUrl ? (
              <>
                {interpolate(tw.runningNote, { hostname: view.runningHost })}{" "}
                <a
                  href={view.runningUrl}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="inline-flex items-center gap-1 font-medium text-foreground hover:underline"
                >
                  {t.emailsAdmin.overview.openWebmail}
                  <UiIcon name="arrow-up-right" className="size-3.5" />
                </a>
              </>
            ) : null
          }
        />
      )}

      {view.kind === "choose" && (
        <div className="rounded-2xl border border-border/50 bg-card p-6">
          <h2 className="text-base font-semibold text-foreground">{tw.chooseTitle}</h2>
          <p className="mt-1 text-sm text-muted-foreground">{tw.chooseBody}</p>
          <div className="mt-4 space-y-2">
            {view.servers.map((s) => (
              <Link
                key={s.id}
                href={`/emails/webmail?serverId=${encodeURIComponent(s.id)}`}
                className="group flex items-center gap-3 rounded-xl border border-border/50 bg-background/40 px-4 py-3 transition-colors hover:border-border hover:bg-muted/40"
              >
                <div className="flex size-9 shrink-0 items-center justify-center rounded-lg bg-muted text-muted-foreground">
                  <UiIcon name="inbox" className="size-4" />
                </div>
                <div className="min-w-0 flex-1">
                  <p className="truncate text-sm font-medium text-foreground">{label(s)}</p>
                  <p className="truncate text-xs text-muted-foreground">
                    {s.completed ? s.host : t.chrome.mailRail.setupIncomplete}
                  </p>
                </div>
                <UiIcon name="chevron-right" className="size-4 shrink-0 text-muted-foreground transition-colors group-hover:text-foreground rtl:rotate-180" />
              </Link>
            ))}
          </div>
        </div>
      )}
    </PageContainer>
  );
}

const primaryButtonClass =
  "inline-flex items-center justify-center gap-2 rounded-xl bg-primary px-6 py-3 text-sm font-semibold text-primary-foreground transition-all hover:-translate-y-0.5 hover:bg-primary/90 hover:shadow-lg hover:shadow-primary/25";

/** The house empty state: illustration, one sentence, one button. */
function Offer({
  title,
  body,
  action,
  note,
}: {
  title: string;
  body: string;
  action: React.ReactNode;
  note?: React.ReactNode;
}) {
  return (
    <div className="rounded-2xl border border-border/50 bg-card px-6 pb-10 text-center">
      <WebmailIllustration className="mx-auto h-44 w-64" />
      <h2 className="mb-2 text-lg font-medium text-foreground/80">{title}</h2>
      <p className="mx-auto mb-8 max-w-sm text-sm leading-relaxed text-muted-foreground">
        {body}
      </p>
      <div className="flex justify-center">{action}</div>
      {note && (
        <p className="mx-auto mt-6 max-w-md text-xs leading-relaxed text-muted-foreground/80">
          {note}
        </p>
      )}
    </div>
  );
}
