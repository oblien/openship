"use client";

import { useEffect, useState } from "react";
import { reportCaughtError as observeCaughtError } from "@repo/core/diagnostics";

function readAcknowledged(key: string): string[] {
  try {
    const value: unknown = JSON.parse(localStorage.getItem(key) ?? "[]");
    return Array.isArray(value)
      ? value.filter((id): id is string => typeof id === "string").slice(-20)
      : [];
  } catch {
    return [];
  }
}

/** Keep dismissals scoped to a customer and synchronized across tabs. */
export function useBillingNotice(storageKey: string, noticeId: string) {
  const [open, setOpen] = useState(false);
  useEffect(() => {
    setOpen(!readAcknowledged(storageKey).includes(noticeId));
    const onStorage = (event: StorageEvent) => {
      if (event.key === storageKey && readAcknowledged(storageKey).includes(noticeId))
        setOpen(false);
    };
    window.addEventListener("storage", onStorage);
    return () => window.removeEventListener("storage", onStorage);
  }, [noticeId, storageKey]);

  function dismiss() {
    setOpen(false);
    try {
      const acknowledged = readAcknowledged(storageKey).filter((id) => id !== noticeId);
      localStorage.setItem(storageKey, JSON.stringify([...acknowledged, noticeId].slice(-20)));
    } catch (diagnosticFailure) {
      observeCaughtError(diagnosticFailure, "dashboard/components/billing/useBillingNotice");
      // Storage is optional; dismissing must work in restricted browsers too.
    }
  }

  return { open, dismiss };
}
