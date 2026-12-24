"use client";

import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";
import { useSession } from "@/lib/auth-client";
import { useCloudResourceKey, useCloudResourceReady } from "@/context/CloudResourceContext";
import {
  getApiErrorCode,
  getApiErrorMessage,
  getActiveOrganizationId,
  subscribeActiveOrganization,
} from "@/lib/api/client";

export function useResourceScope() {
  const { data: session } = useSession();
  const cloud = useCloudResourceKey();
  // Follow the same workspace header as api.*. It can settle after the session
  // loads, or differ from its default when another browser tab switches workspace.
  const organizationId = useSyncExternalStore(
    subscribeActiveOrganization,
    getActiveOrganizationId,
    () => null,
  );
  return `${session?.user.id ?? "local"}:${organizationId ?? session?.session.activeOrganizationId ?? ""}:${cloud}`;
}

/** A scoped handoff must wait for both identities instead of capturing a loading key. */
export function useResourceScopeReady() {
  const { data: session, isPending } = useSession();
  const cloudReady = useCloudResourceReady();
  return !!session && !isPending && cloudReady;
}

/** A single in-flight refresh; stale results can never populate another account. */
export function useScopedResource<T>(
  fetcher: () => Promise<T>,
  interval: number | ((data: T) => number) = 0,
) {
  const scope = useResourceScope();
  const [state, setState] = useState<{
    owner: string;
    source: typeof fetcher;
    revision: number;
    data: T | null;
    error: string | null;
    errorCode?: string | null;
    loading: boolean;
  }>({ owner: scope, source: fetcher, revision: 0, data: null, error: null, loading: true });
  const [revision, setRevision] = useState(0);
  const refresh = useCallback(() => setRevision((value) => value + 1), []);
  useEffect(() => {
    let active = true;
    let timer: ReturnType<typeof setTimeout>;
    const poll = async () => {
      let delay = typeof interval === "number" ? interval : 5000;
      try {
        const data = await fetcher();
        delay = typeof interval === "number" ? interval : interval(data);
        if (active) setState({ owner: scope, source: fetcher, revision, data, error: null, loading: false });
      } catch (error) {
        if (!active) return;
        const errorCode = getApiErrorCode(error);
        // Do not keep showing a previous response or poll after access is denied.
        const denied = errorCode === "BILLING_ACCESS_REQUIRED";
        if (denied) delay = 0;
        setState((previous) => ({
          owner: scope,
          source: fetcher,
          revision,
          data: !denied && previous.owner === scope && previous.source === fetcher ? previous.data : null,
          error: getApiErrorMessage(error),
          errorCode,
          loading: false,
        }));
      } finally {
        const next = () => {
          if (!active) return;
          if (document.visibilityState === "visible") void poll();
          else timer = setTimeout(next, delay);
        };
        if (active && delay) timer = setTimeout(next, delay);
      }
    };
    void poll();
    return () => {
      active = false;
      clearTimeout(timer);
    };
  }, [fetcher, interval, scope, revision]);
  const current = state.owner === scope && state.source === fetcher;
  const refreshing = current && state.revision !== revision;
  const retryingWithoutData = refreshing && state.error !== null && state.data === null;
  return {
    data: current ? state.data : null,
    error: current && !refreshing ? state.error : null,
    ...(current && !refreshing && state.errorCode ? { errorCode: state.errorCode } : {}),
    loading: !current || state.loading || retryingWithoutData,
    refreshing,
    refresh,
  };
}

export function useScopedMutation(onError?: (error: unknown) => boolean) {
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const active = useRef(true);
  const pending = useRef(false);
  useEffect(() => {
    active.current = true;
    return () => {
      active.current = false;
    };
  }, []);
  const execute = async <T>(operation: () => Promise<T>): Promise<T | null> => {
    if (pending.current) return null;
    pending.current = true;
    setBusy(true);
    setError(null);
    try {
      const result = await operation();
      return active.current ? result : null;
    } catch (error) {
      if (active.current && !onError?.(error)) setError(getApiErrorMessage(error));
      return null;
    } finally {
      pending.current = false;
      if (active.current) setBusy(false);
    }
  };
  return { execute, busy, error, setError };
}
