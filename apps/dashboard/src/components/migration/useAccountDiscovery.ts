"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import {
  mapConcurrent,
  type DiscoveryPage,
  type DiscoveryIssue,
  type ImportProvider,
} from "@repo/core";
import { reportClientError } from "@/lib/error-reporting";
import { providerImportApi } from "@/lib/api/provider-import";

// Keep the in-browser graph bounded even when many regions are populated.
const maxScanResources = 10_000;
type Page = DiscoveryPage & { scope: string; ticket: string };
export interface AccountScan {
  pages: Page[];
  total: number;
  running: boolean;
  retrying?: string;
  failedRetry?: string;
  issues: DiscoveryIssue[];
}

// Keep the completed scan in the wizard while the user reviews a project.
// Each request gets a scoped ticket. Only two pages can be in flight at once.
export function useAccountDiscovery(provider: ImportProvider, connectionId: string) {
  const [scan, setScan] = useState<AccountScan>();
  const current = useRef<AbortController | null>(null);
  const clear = useCallback(() => {
    current.current?.abort();
    current.current = null;
    setScan(undefined);
  }, []);
  useEffect(() => {
    clear();
    return () => current.current?.abort();
  }, [provider, connectionId, clear]);

  async function start() {
    current.current?.abort();
    const run = (current.current = new AbortController());
    const { signal } = run;
    const input = { provider, connectionId };
    const pages: Page[] = [];
    const issues: DiscoveryIssue[] = [];
    let total = 0;
    let remaining = maxScanResources;
    const report = (running: boolean) => {
      if (!signal.aborted) setScan({ total, running, issues: [...issues], pages: [...pages] });
    };
    report(true);
    try {
      const plan = await providerImportApi.discover(input, signal);
      if (signal.aborted) return;
      total = plan.pages.length;
      issues.push(...plan.issues);
      report(true);
      await mapConcurrent(plan.pages, 2, async (page) => {
        if (signal.aborted || !remaining) return;
        try {
          const result = await providerImportApi.discover({ ...input, page }, signal);
          if (signal.aborted || !remaining) return;
          const resources = result.resources.slice(0, remaining);
          remaining -= resources.length;
          pages.push({ ...page, resources, issues: result.issues });
          if (!remaining && (pages.length < total || resources.length < result.resources.length)) {
            issues.push({ source: provider, reason: "limit" });
          }
        } catch (error) {
          if (signal.aborted) return;
          reportClientError(error, { component: "migration/discovery/page" });
          pages.push({
            ...page,
            resources: [],
            issues: [{ source: page.scope, reason: "unavailable" }],
          });
        }
        report(true);
      });
    } catch (error) {
      if (signal.aborted) return;
      reportClientError(error, { component: "migration/discovery/plan" });
      issues.push({ source: provider, reason: "unavailable" });
    } finally {
      report(false);
    }
  }
  // Use the original ticket so cross-region references keep the same signing
  // context. A retry never replaces another scope or erases it on failure.
  async function retryScope(scope: string) {
    if (!scan || scan.running || scan.retrying) return;
    const prior = scan.pages.find((p) => p.scope === scope);
    if (!prior) return;
    current.current?.abort();
    const run = (current.current = new AbortController());
    const { signal } = run;
    setScan({ ...scan, failedRetry: undefined, retrying: scope });
    try {
      const result = await providerImportApi.discover(
        { provider, connectionId, page: { scope, ticket: prior.ticket } },
        signal,
      );
      if (signal.aborted) return;
      const available = scan.pages.reduce(
        (capacity, page) => (page === prior ? capacity : capacity - page.resources.length),
        maxScanResources,
      );
      const issues = [...result.issues];
      if (result.resources.length > available) issues.push({ source: scope, reason: "limit" });
      const next = { ...prior, resources: result.resources.slice(0, available), issues };
      setScan({
        ...scan,
        failedRetry: undefined,
        pages: scan.pages.map((page) => (page === prior ? next : page)),
      });
    } catch (error) {
      if (signal.aborted) return;
      reportClientError(error, { component: "migration/discovery/retry" });
      setScan({ ...scan, failedRetry: scope });
    }
  }
  function stop() {
    current.current?.abort();
    setScan((s) => s && { ...s, running: false });
  }
  return { scan, start, stop, clear, retryScope };
}
