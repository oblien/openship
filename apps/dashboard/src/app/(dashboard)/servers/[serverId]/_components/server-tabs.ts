import type { IconName } from "@repo/ui/icons";
export type ServerTab =
  | "runs"
  | "overview"
  | "activity"
  | "migrations"
  | "components"
  | "pages"
  | "security"
  | "ports"
  | "firewall"
  | "terminal";
/** Connected self-hosted server tools. Managed pools use Resources instead. */
export const SERVER_TABS: { key: ServerTab; icon: IconName; desktopOnly?: boolean }[] = [
  { key: "overview", icon: "grid" },
  { key: "activity", icon: "activity" },
  { key: "runs", icon: "terminal" },
  { key: "migrations", icon: "migration" },
  { key: "components", icon: "server-settings" },
  { key: "firewall", icon: "shield" },
  { key: "security", icon: "shield" },
  { key: "pages", icon: "code" },
  { key: "ports", icon: "port-forwarding", desktopOnly: true },
  { key: "terminal", icon: "terminal" },
];

/** Keep other options (including desktop navigation) on server links. */
export function serverTabHref(pathname: string, search: string, tab: ServerTab, metric?: string) {
  const params = new URLSearchParams(search);
  params.set("tab", tab);
  if (tab === "activity" && metric) params.set("metric", metric);
  if (tab !== "activity") params.delete("metric");
  return `${pathname}?${params}`;
}
