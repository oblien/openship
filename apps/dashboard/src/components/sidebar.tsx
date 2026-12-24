"use client";

import { UserAvatar } from "@/components/ui/UserAvatar";

import { reportCaughtError as observeCaughtError } from "@repo/core/diagnostics";
import { Icon as UiIcon } from "@repo/ui/icons";

import Link from "next/link";
import { usePathname, useRouter, useSearchParams } from "next/navigation";
import { useEffect, useState } from "react";
import { authClient, signOut } from "@/lib/auth-client";
import { useTheme } from "@/components/theme-provider";
import { ThemeIcon } from "@/components/theme-icon";
import { useBrandName, useI18n, interpolate } from "@/components/i18n-provider";
import { Logo } from "@/components/logo";
import { useAuth } from "@/context/AuthContext";
import { usePlatform } from "@/context/PlatformContext";
import { useCloud } from "@/context/CloudContext";
import { DismissiblePopover } from "@/components/ui/Popover";
import { MailServerSwitcher } from "@/components/mail-server-switcher";
import { useMailScope } from "@/context/MailScopeContext";
import { setActiveOrganizationId } from "@/lib/api/client";
import { WORKSPACE_NAME_CHANGED, type WorkspaceNameChange } from "@/lib/workspace-name";
import { projectsApi } from "@/lib/api";
import { useSidebarCollapse } from "@/hooks/useSidebarCollapse";
import { useSidebarLayout } from "@/context/SidebarLayoutContext";
import { useIssueCounts } from "@/hooks/useIssueCounts";
import { usePendingCheckouts } from "@/components/billing/PendingCheckoutsContext";
import { countProjectCollections, getSidebarNavCountsRevision, subscribeSidebarNavCounts } from "@/lib/sidebar-nav-counts";
import {
  getMailNavSections,
  getNavSections,
  isNavItemActive,
  mailTabHref,
} from "@/lib/sidebar-nav";

/**
 * Org list / member shapes from Better Auth's organization plugin.
 * Mirrors the inline types used in account-switcher.tsx and TeamTab.tsx.
 */
interface SidebarOrg {
  id: string;
  name: string;
  slug?: string | null;
  logo?: string | null;
}

interface SidebarMember {
  id: string;
  userId: string;
  role: string;
}

/**
 * Module-level singleton — Better Auth's React client wraps the
 * organization plugin in a Proxy whose property accesses return a fresh
 * reference, so capturing it inside the component body and using it as a
 * useEffect dep creates an infinite render loop. See TeamTab for the
 * full explanation.
 */
const sidebarOrgClient = (
  authClient as unknown as {
    organization: {
      list: () => Promise<{ data?: SidebarOrg[] }>;
      setActive: (opts: { organizationId: string }) => Promise<{ error?: { message?: string } }>;
      getFullOrganization: (opts?: {
        organizationId: string;
      }) => Promise<{ data?: { id: string; members?: SidebarMember[] } | null }>;
    };
  }
).organization;

export function Sidebar({
  mobileOpen = false,
  onCloseMobile,
  securityCount = 0,
}: {
  mobileOpen?: boolean;
  onCloseMobile?: () => void;
  securityCount?: number;
} = {}) {
  const { user } = useAuth();
  const { selfHosted, deployMode, authMode, machineName, productView } = usePlatform();
  const { connected: cloudConnected, cloudUser } = useCloud();
  const isDesktop = deployMode === "desktop";

  // The primary identity in the sidebar header is ALWAYS the local Better
  // Auth user (the "who am I on this self-hosted instance" - the operator-
  // of-record whose org, team, audit log, and permissions every other
  // surface in the dashboard is scoped to). A cloud connection is a
  // CREDENTIAL the local user HOLDS (used to mint namespace tokens, proxy
  // GitHub App, etc.) - not an identity replacement.
  //
  // The external SaaS profile (cloudUser.name / cloudUser.email) belongs in
  // Settings -> CloudConnection where it lives as a "Linked to Openship
  // Cloud as <email>" card. We surface it here only as a small secondary
  // hint line under the local identity when a cloud session is active, so
  // the operator can see WHICH external account is linked without ever
  // having the local user's name swapped out from under them.
  //
  // Fallback for the zero-auth desktop case (Electron build where no
  // Better Auth user exists yet, e.g. fresh install before onboarding):
  // fall back to machineName, NEVER to the cloud profile.
  const displayName =
    user?.name || user?.email?.split("@")[0] || (isDesktop ? machineName || "Local User" : "");
  const displayEmail = user?.email || (isDesktop ? "Desktop" : "");
  const cloudBadge = cloudConnected ? cloudUser : null;
  const displayInitial = displayName?.[0] ?? displayEmail?.[0] ?? "?";
  const isSaaS = (!selfHosted && !isDesktop) || cloudConnected;
  const [navCounts, setNavCounts] = useState<ReturnType<typeof countProjectCollections> | null>(
    null,
  );
  const supportAvailable = isSaaS || !!navCounts?.hasCloudProjects;
  const mailView = productView === "mail";
  const mailScope = useMailScope();
  const navSections = mailView
    ? getMailNavSections({
        loaded: mailScope.loaded,
        serverCount: mailScope.servers.length,
        activeServerId: mailScope.activeServerId,
        activeCompleted: !!mailScope.activeServer?.completed,
        selfHosted,
        supportAvailable,
      })
    : getNavSections(isSaaS, selfHosted, supportAvailable);
  const pathname = usePathname();
  const searchParams = useSearchParams();
  const router = useRouter();
  const { toggle } = useTheme();
  const { t } = useI18n();
  const brand = useBrandName();
  const { autoCollapse } = useSidebarLayout();
  const collapseScope =
    pathname === "/scale" || pathname.startsWith("/scale/")
      ? "scale"
      : pathname === "/billing/plans"
        ? "plans"
        : null;
  const { collapsed: desktopCollapsed, toggleCollapsed } = useSidebarCollapse(
    collapseScope,
    collapseScope === "scale" || autoCollapse,
  );
  const collapsed = !mobileOpen && desktopCollapsed;
  const [loggingOut, setLoggingOut] = useState(false);
  const [navCountsRevision, setNavCountsRevision] = useState(getSidebarNavCountsRevision);

  useEffect(
    () =>
      subscribeSidebarNavCounts(() => {
        setNavCountsRevision(getSidebarNavCountsRevision());
      }),
    [],
  );

  // Workspace switcher state, hydrated on mount.
  const [orgsOpen, setOrgsOpen] = useState(false);
  const [orgs, setOrgs] = useState<SidebarOrg[]>([]);
  const [activeOrgId, setActiveOrgId] = useState<string | null>(null);
  const [activeOrgRole, setActiveOrgRole] = useState<string | null>(null);
  const [orgRoles, setOrgRoles] = useState<Record<string, string>>({});
  const [orgsLoaded, setOrgsLoaded] = useState(false);
  const [switchingOrgId, setSwitchingOrgId] = useState<string | null>(null);
  const hasMonitoring = navSections.some(({ items }) => items.some(({ key }) => key === "issues"));
  const issueCounts = useIssueCounts(orgsLoaded && hasMonitoring ? activeOrgId : undefined);
  const payments = usePendingCheckouts();
  const countFor = (key: string): number | null => {
    // Monitoring shows actionable issues and resources with security findings.
    if (key === "issues")
      return (issueCounts?.outage ?? 0) + (issueCounts?.actionRequired ?? 0) + securityCount;
    if (key === "projects" || key === "apps") return navCounts?.[key] ?? null;
    if (key === "billing") return payments?.attentionCount ?? null;
    return null;
  };

  // Fetch on mount so the trigger shows the current org name without
  // waiting for the user to click. Cheap (one /list call) and mirrors
  // the AccountSwitcher pattern.
  useEffect(() => {
    let cancelled = false;
    // A rename may finish while the initial workspace list is in flight.
    let namesDuringLoad: Map<string, string> | null = new Map();
    function updateWorkspaceName(event: Event) {
      const { organizationId, name } = (event as CustomEvent<WorkspaceNameChange>).detail;
      namesDuringLoad?.set(organizationId, name);
      setOrgs((current) =>
        current.map((org) => (org.id === organizationId ? { ...org, name } : org)),
      );
    }
    window.addEventListener(WORKSPACE_NAME_CHANGED, updateWorkspaceName);
    (async () => {
      try {
        const [listRes, activeRes] = await Promise.all([
          sidebarOrgClient.list(),
          sidebarOrgClient.getFullOrganization().catch((diagnosticFailure) => { observeCaughtError(diagnosticFailure, "dashboard/components/sidebar"); return ({ data: null }); }),
        ]);
        if (cancelled) return;
        const list = listRes.data ?? [];
        setOrgs(list.map((org) => ({ ...org, name: namesDuringLoad?.get(org.id) ?? org.name })));
        namesDuringLoad = null;
        const aid = (activeRes.data as { id: string } | null)?.id ?? null;
        setActiveOrgId(aid);
        setActiveOrganizationId(aid);
        setOrgsLoaded(true);
        // Per-workspace role for EVERY row (not just the active one) so you can
        // tell which workspaces you own. One getFullOrganization per org;
        // failures just leave that row's chip off.
        try {
          const entries = await Promise.all(
            list.map(async (o) => {
              try {
                const full = await sidebarOrgClient.getFullOrganization({ organizationId: o.id });
                const me = full.data?.members?.find((m) => m.userId === user?.id);
                return [o.id, me?.role ?? null] as const;
              } catch (diagnosticFailure) {
                observeCaughtError(diagnosticFailure, "dashboard/components/sidebar");
                return [o.id, null] as const;
              }
            }),
          );
          if (cancelled) return;
          const map = Object.fromEntries(entries.filter(([, r]) => r)) as Record<string, string>;
          setOrgRoles(map);
          if (aid) setActiveOrgRole(map[aid] ?? null);
        } catch (diagnosticFailure) {
          observeCaughtError(diagnosticFailure, "dashboard/components/sidebar");
          /* role chips optional */
        }
      } catch (diagnosticFailure) {
        observeCaughtError(diagnosticFailure, "dashboard/components/sidebar");
        /* org switcher hidden when fetch fails */
      }
    })();
    return () => {
      cancelled = true;
      window.removeEventListener(WORKSPACE_NAME_CHANGED, updateWorkspaceName);
    };
  }, [user?.id]);

  // Both collections come from the same home payload. Keep their counts separate
  // and retain app ids so their shared project detail route highlights Apps.
  //
  // Gated on `orgsLoaded`: the count fetch must run under the resolved active
  // org (the org effect above sets `setActiveOrganizationId` a round-trip
  // later). Firing on mount races that and can pull an extra project from the
  // wrong scope — the "2 real projects showed 3" bug. Re-runs on org switch.
  useEffect(() => {
    if (!orgsLoaded) return;
    let cancelled = false;
    setNavCounts(null);
    projectsApi
      .getHome()
      .then((res) => {
        if (cancelled || !res?.success || !Array.isArray(res.projects)) return;
        setNavCounts(countProjectCollections(res.projects));
      })
      .catch((diagnosticFailure) => {
        observeCaughtError(diagnosticFailure, "dashboard/components/sidebar");
        /* counts are optional chrome — silent on failure */
      });
    return () => {
      cancelled = true;
    };
  }, [orgsLoaded, activeOrgId, navCountsRevision]);

  async function handleOrgSwitch(orgId: string) {
    if (orgId === activeOrgId) {
      setOrgsOpen(false);
      return;
    }
    setSwitchingOrgId(orgId);
    try {
      const res = await sidebarOrgClient.setActive({ organizationId: orgId });
      if (res.error) {
        setSwitchingOrgId(null);
        return;
      }
      setActiveOrganizationId(orgId);
      // Reload so every list endpoint re-fetches under the new scope.
      window.location.reload();
    } catch (diagnosticFailure) {
      observeCaughtError(diagnosticFailure, "dashboard/components/sidebar");
      setSwitchingOrgId(null);
    }
  }

  async function handleLogout() {
    setLoggingOut(true);
    try {
      if (isDesktop && (window as any).desktop?.reset) {
        // Desktop: reset config and return to Electron onboarding
        await (window as any).desktop.reset();
        return;
      }
      await signOut();
      router.push("/login");
    } catch (diagnosticFailure) {
      observeCaughtError(diagnosticFailure, "dashboard/components/sidebar");
      setLoggingOut(false);
    }
  }

  const activeOrg = orgs.find((o) => o.id === activeOrgId) ?? orgs[0] ?? null;
  const showOrgSwitcher = orgsLoaded && !!activeOrg;

  // `?tab=` is only meaningful for the mail rail's entries, which all share the
  // /emails route; every other item still matches by path (see isNavItemActive).
  const currentTab = searchParams.get("tab");
  const navPathname = pathname.startsWith("/projects/") && navCounts?.appIds.has(pathname.split("/")[2] ?? "")
    ? "/apps"
    : pathname;

  const label = (key: string, source?: "nav" | "mailTab") =>
    source === "mailTab"
      ? ((t.emailsAdmin.panel.tabs as unknown as Record<string, string>)[key] ?? key)
      : ((t.dashboard.nav as unknown as Record<string, string>)[key] ?? key);

  const sectionLabel = (key: string) =>
    (t.dashboard.nav.sections as unknown as Record<string, string>)[key] ?? key;

  // The primary CTA. Mail view swaps New Project for Add mailbox, but only once
  // there's an installed server to add one to — before that the rail's own "Set
  // up mail" entry IS the primary action, and a second button just repeats it.
  const cta: { href: string; labelKey: string } | null = mailView
    ? mailScope.activeServerId && mailScope.activeServer?.completed
      ? { href: mailTabHref(mailScope.activeServerId, "mailboxes"), labelKey: "addMailbox" }
      : null
    : { href: "/library", labelKey: "new-project" };

  return (
    <aside
      id="dashboard-sidebar"
      className={`my-3 ms-3 flex shrink-0 flex-col rounded-2xl border border-border/50 bg-card transition-[width] duration-200 overflow-hidden ${
        collapsed ? "w-[72px]" : "w-[260px]"
      }`}
    >
      {/* ── Header ───────────────────────────────────────────── */}
      <div
        className={`app-sidebar-header flex items-center px-5 py-6 ${collapsed ? "flex-col gap-3 pb-3" : "justify-between"}`}
      >
        <div className="flex items-center gap-2.5 min-w-0">
          <Logo size={26} className="shrink-0" />
          {!collapsed && (
            <span className="text-base font-semibold tracking-tight text-foreground truncate">
              {brand}
            </span>
          )}
        </div>

        {/* Controls */}
        <div className={`flex items-center ${collapsed ? "flex-col gap-1" : "gap-1"}`}>
          <button
            onClick={toggle}
            className="flex size-8 items-center justify-center rounded-xl text-muted-foreground transition-colors hover:bg-foreground/[0.06] hover:text-foreground"
            aria-label={t.auth.toggleTheme}
            title={t.auth.toggleTheme}
          >
            {/* Icon shows the CURRENT theme; clicking cycles light → dim → dark. */}
            <ThemeIcon className="size-4" />
          </button>
          <button
            type="button"
            onClick={mobileOpen ? onCloseMobile : toggleCollapsed}
            aria-label={collapsed ? t.dashboard.sidebar.expand : t.dashboard.sidebar.collapse}
            aria-expanded={!collapsed}
            aria-controls="dashboard-sidebar"
            title={collapsed ? t.dashboard.sidebar.expand : t.dashboard.sidebar.collapse}
            className="flex size-8 items-center justify-center rounded-xl text-muted-foreground transition-colors hover:bg-foreground/[0.06] hover:text-foreground"
          >
            {mobileOpen ? <UiIcon name="close" className="size-4" /> : collapsed ? (
              <UiIcon name="sidebar-open" className="size-4 rtl:rotate-180" />
            ) : (
              <UiIcon name="sidebar-close" className="size-4 rtl:rotate-180" />
            )}
          </button>
        </div>
      </div>

      <div className="mx-3 h-px bg-border/60" />

      {/* ── Nav sections ────────────────────────────────────────── */}
      <div className="relative flex-1 min-h-0">
        <nav className="h-full overflow-y-auto px-3 pt-3 pb-12">
          {navSections.map(({ section, items }, si) => (
            <div key={section ?? si} className={si > 0 ? "mt-5" : undefined}>
              {!collapsed && section && (
                <p className="mb-2 px-2 text-[11px] font-semibold uppercase tracking-widest text-muted-foreground/60">
                  {sectionLabel(section)}
                </p>
              )}
              {collapsed && si > 0 && <div className="my-3 mx-2 h-px bg-border/60" />}
              {/* Which mail server the entries below are about. Above the items,
                  because every one of them is scoped to it. */}
              {mailView && section === "mail" && <MailServerSwitcher collapsed={collapsed} />}
              <div className="space-y-1">
                {items.map((item) => {
                  const { key, href, icon: Icon, labelSource } = item;
                  const active = isNavItemActive(item, navPathname, currentTab);
                  const count = countFor(key);
                  const attentionBadge = key === "issues" || key === "billing";
                  const attentionLabel =
                    key === "issues" && count != null && count > 0
                      ? `${label(key, labelSource)}: ${count === 1 ? t.dashboard.home.oneIssue : interpolate(t.dashboard.home.manyIssues, { n: String(count) })}`
                      : key === "billing" && count != null && count > 0
                        ? `${label(key, labelSource)}: ${interpolate(t.billing.pendingPayments.count, { count: String(count) })}`
                        : undefined;
                  return (
                    <Link
                      key={key}
                      href={href}
                      title={collapsed ? (attentionLabel ?? label(key, labelSource)) : undefined}
                      aria-label={attentionLabel}
                      aria-current={active ? "page" : undefined}
                      className={`th-nav-item relative flex items-center rounded-xl px-3 py-2.5 text-[15px] font-medium transition-colors ${
                        collapsed ? "justify-center" : "gap-3"
                      }`}
                    >
                      <UiIcon name={Icon} className="size-5 shrink-0" />
                      {!collapsed && (
                        <span className="flex-1 truncate">{label(key, labelSource)}</span>
                      )}
                      {/* Keep attention counts accessible when the rail is collapsed. */}
                      {(!collapsed || attentionBadge) && count != null && count > 0 && (
                        <span
                          className={[
                            "shrink-0 tabular-nums",
                            collapsed ? "absolute -end-0.5 -top-0.5 min-w-4 text-center text-[10px]" : "text-[13px]",
                            attentionBadge
                              ? `rounded-full bg-danger/10 py-0.5 text-danger ${collapsed ? "px-1" : "px-2"}`
                              : "text-muted-foreground/45",
                          ].join(" ")}
                        >
                          {count}
                        </span>
                      )}
                    </Link>
                  );
                })}
              </div>
            </div>
          ))}
        </nav>
        {/* Fade the bottom of the scroll into the sidebar bg so the list ends
            smoothly behind the CTA instead of cutting off hard. */}
        {/* Fade masks nav overflow scrolling under the button. --card is a
            white-based translucent token, so the default fades toward
            transparent-WHITE — fine on light, but a light sheen on the mid-gray
            dim card and invisible on the near-black dark card. Use the solid
            card hue in dim AND dark so the ramp stays the card's own color. */}
        {/* Scroll fade. ONE gradient for every theme: --th-card-on-page is the
            opaque composite of this card over the page, so the fade starts at
            exactly the surface behind it. The per-theme variants this replaces
            faded from --th-card-bg-solid (the MODAL surface) — #060606 in dark
            against a real sidebar of #0d0d0d, i.e. a black band. */}
        <div className="pointer-events-none absolute inset-x-0 bottom-0 h-14 bg-gradient-to-t from-[var(--th-card-on-page)] to-transparent" />
      </div>

      {/* ── Primary action ──────────────────────────────────── */}
      {cta && (
        <div className="px-3 pb-2">
          <Link
            href={cta.href}
            title={collapsed ? label(cta.labelKey) : undefined}
            className="th-btn-accent flex items-center justify-center gap-2.5 rounded-xl px-3 py-2.5 text-sm font-semibold transition-all overflow-hidden hover:brightness-110"
          >
            <UiIcon name="plus" className="size-4" />
            {!collapsed && <span>{label(cta.labelKey)}</span>}
          </Link>
        </div>
      )}

      {/* ── Account / Org switcher ──────────────────────────── */}
      <div className="px-3 pb-4 pt-1">
        <div className="mx-2 mb-3 h-px bg-border/60" />
        {!collapsed && (
          <p className="mb-2 px-2 text-[11px] font-semibold uppercase tracking-widest text-muted-foreground/60">
            {t.dashboard.nav.sections.account}
          </p>
        )}

        {showOrgSwitcher ? (
          <DismissiblePopover open={orgsOpen} onOpenChange={setOrgsOpen} className="relative">
            {/* Trigger — current org + chevron, Cloudflare-style */}
            <button
              type="button"
              onClick={() => setOrgsOpen((v) => !v)}
              className={`group flex w-full items-center rounded-xl px-2 py-2 text-start transition-colors hover:bg-foreground/[0.06] ${
                collapsed ? "justify-center" : "gap-3"
              }`}
              aria-haspopup="dialog"
              aria-expanded={orgsOpen}
              title={collapsed ? activeOrg?.name : undefined}
            >
              {/* Org avatar / initial */}
              {activeOrg?.id === `org_${user?.id}` ? <UserAvatar image={user?.image} name={displayName} /> : (
                <div className="flex size-9 shrink-0 items-center justify-center rounded-xl bg-foreground/[0.08] text-sm font-semibold uppercase text-foreground">
                  {activeOrg?.name?.[0] ?? <UiIcon name="building" className="size-4" />}
                </div>
              )}

              {!collapsed && (
                <>
                  <div className="min-w-0 flex-1">
                    <p className="truncate text-[14px] font-semibold leading-tight text-foreground">
                      {activeOrg?.name ?? t.chrome.sidebar.workspaceFallback}
                    </p>
                    <p className="truncate text-[12px] leading-tight text-muted-foreground">
                      {orgs.length > 1
                        ? interpolate(t.chrome.sidebar.workspacesCount, {
                            count: String(orgs.length),
                          })
                        : displayEmail}
                    </p>
                  </div>
                  <UiIcon name="chevrons-up-down" className="size-4 shrink-0 text-muted-foreground transition-colors group-hover:text-foreground" />
                </>
              )}
            </button>

            {/* Popover — shown to the side when collapsed, above when expanded */}
            {orgsOpen && (
              <div
                className={`absolute z-50 overflow-hidden rounded-2xl border border-border/50 bg-popover shadow-[var(--th-dropdown-shadow)] ${
                  collapsed ? "start-full bottom-0 ms-2 w-72" : "start-0 end-0 bottom-full mb-2"
                }`}
              >
                {/* Heading */}
                <div className="px-3 pt-3 pb-2">
                  <p className="text-[11px] font-semibold uppercase tracking-widest text-muted-foreground/70">
                    {t.chrome.sidebar.switchOrganization}
                  </p>
                </div>

                {/* Org list */}
                <div className="max-h-64 overflow-y-auto pb-1">
                  {orgs.map((o) => {
                    const isCurrent = o.id === activeOrgId;
                    const isSwitching = switchingOrgId === o.id;
                    return (
                      <button
                        key={o.id}
                        type="button"
                        onClick={() => handleOrgSwitch(o.id)}
                        disabled={!!switchingOrgId}
                        className={`flex w-full items-center gap-2.5 px-3 py-2 text-start transition-colors hover:bg-foreground/[0.05] disabled:opacity-60 ${
                          isCurrent ? "bg-foreground/[0.03]" : ""
                        }`}
                      >
                        <div className="flex size-7 shrink-0 items-center justify-center rounded-lg bg-foreground/[0.08] text-[12px] font-semibold uppercase text-foreground">
                          {o.name?.[0] ?? <UiIcon name="building" className="size-3.5" />}
                        </div>
                        <div className="min-w-0 flex-1">
                          <p className="truncate text-[13px] font-medium leading-tight text-foreground">
                            {o.name}
                          </p>
                          <p className="mt-0.5 flex items-center gap-1.5 truncate text-[11px] leading-tight text-muted-foreground">
                            {isCurrent && (
                              <span className="rounded-md bg-foreground/[0.06] px-1.5 py-0.5 font-medium uppercase tracking-wide text-[10px] text-muted-foreground">
                                {t.chrome.sidebar.current}
                              </span>
                            )}
                            {user?.id && o.id === `org_${user.id}` && (
                              <span className="text-muted-foreground/80">
                                {t.chrome.sidebar.personal}
                              </span>
                            )}
                            {orgRoles[o.id] && (
                              <span className="capitalize text-muted-foreground/80">
                                {orgRoles[o.id]}
                              </span>
                            )}
                          </p>
                        </div>
                        {isCurrent && !isSwitching && (
                          <UiIcon name="check" className="size-4 shrink-0 text-primary" />
                        )}
                        {isSwitching && (
                          <UiIcon name="spinner" className="size-4 shrink-0 animate-spin text-muted-foreground" />
                        )}
                      </button>
                    );
                  })}
                </div>

                {/* Footer separator + signed-in-as + sign out */}
                <div className="border-t border-border/40 px-2 py-2">
                  <div className="flex items-center gap-2.5 rounded-xl px-2 py-1.5">
                    <UserAvatar image={user?.image} name={displayInitial} className="size-7 text-[11px]" />
                    <div className="min-w-0 flex-1">
                      <p className="truncate text-[12px] font-medium leading-tight text-foreground">
                        {displayName}
                      </p>
                      <p className="truncate text-[11px] leading-tight text-muted-foreground">
                        {displayEmail}
                      </p>
                      {cloudBadge?.email && (
                        <p
                          className="truncate text-[10px] leading-tight text-muted-foreground/70"
                          title={interpolate(t.chrome.sidebar.linkedToCloud, {
                            email: cloudBadge.email,
                          })}
                        >
                          {interpolate(t.chrome.sidebar.cloudLabel, { email: cloudBadge.email })}
                        </p>
                      )}
                    </div>
                  </div>
                  <button
                    type="button"
                    onClick={handleLogout}
                    disabled={loggingOut}
                    className="mt-1 flex w-full items-center gap-2 rounded-xl px-2 py-2 text-[13px] font-medium text-muted-foreground transition-colors hover:bg-foreground/[0.06] hover:text-foreground disabled:opacity-50"
                  >
                    {loggingOut ? (
                      <UiIcon name="spinner" className="size-4 animate-spin" />
                    ) : (
                      <UiIcon name="logout" className="size-4" />
                    )}
                    {isDesktop ? t.chrome.sidebar.backToSetup : t.dashboard.user.logout}
                  </button>
                </div>
              </div>
            )}
          </DismissiblePopover>
        ) : (
          /* Fallback: no org context (desktop / pre-org-bootstrap / fetch
             failure). Keep the original avatar + email + sign-out row so
             the operator can still log out. */
          <>
            <div
              className={`flex items-center rounded-xl px-2 py-2 ${
                collapsed ? "justify-center" : "gap-3"
              }`}
            >
              <UserAvatar image={user?.image} name={displayInitial} />

              {!collapsed && (
                <>
                  <div className="min-w-0 flex-1">
                    <p className="truncate text-[14px] font-medium leading-tight text-foreground">
                      {displayName}
                    </p>
                    <p className="truncate text-[12px] leading-tight text-muted-foreground">
                      {displayEmail}
                    </p>
                    {cloudBadge?.email && (
                      <p
                        className="truncate text-[11px] leading-tight text-muted-foreground/70"
                        title={interpolate(t.chrome.sidebar.linkedToCloud, {
                          email: cloudBadge.email,
                        })}
                      >
                        {interpolate(t.chrome.sidebar.cloudLabel, { email: cloudBadge.email })}
                      </p>
                    )}
                  </div>
                  <button
                    onClick={handleLogout}
                    disabled={loggingOut}
                    className="flex size-8 shrink-0 items-center justify-center rounded-xl text-muted-foreground transition-colors hover:bg-foreground/[0.06] hover:text-foreground disabled:opacity-50"
                    aria-label={isDesktop ? t.chrome.sidebar.backToSetup : t.dashboard.user.logout}
                    title={isDesktop ? t.chrome.sidebar.backToSetup : t.dashboard.user.logout}
                  >
                    {loggingOut ? (
                      <UiIcon name="spinner" className="size-4 animate-spin" />
                    ) : (
                      <UiIcon name="logout" className="size-4" />
                    )}
                  </button>
                </>
              )}
            </div>

            {collapsed && (
              <button
                onClick={handleLogout}
                disabled={loggingOut}
                className="mt-2 flex w-full items-center justify-center rounded-xl py-2.5 text-muted-foreground transition-colors hover:bg-foreground/[0.06] hover:text-foreground disabled:opacity-50"
                title={isDesktop ? t.chrome.sidebar.backToSetup : t.dashboard.user.logout}
              >
                {loggingOut ? (
                  <UiIcon name="spinner" className="size-4 animate-spin" />
                ) : (
                  <UiIcon name="logout" className="size-4" />
                )}
              </button>
            )}
          </>
        )}

        {/* Collapsed: surface logout when switcher is shown but popover
            closed, so users without a pointer-friendly path still have a
            shortcut. The switcher itself handles the trigger spot. */}
        {collapsed && showOrgSwitcher && !orgsOpen && (
          <button
            onClick={handleLogout}
            disabled={loggingOut}
            className="mt-2 flex w-full items-center justify-center rounded-xl py-2.5 text-muted-foreground transition-colors hover:bg-foreground/[0.06] hover:text-foreground disabled:opacity-50"
            title={isDesktop ? t.chrome.sidebar.backToSetup : t.dashboard.user.logout}
          >
            {loggingOut ? (
              <UiIcon name="spinner" className="size-4 animate-spin" />
            ) : (
              <UiIcon name="logout" className="size-4" />
            )}
          </button>
        )}
      </div>
    </aside>
  );
}
