import { useCallback, useEffect, useRef, useState } from "react";
import type { HostingRouteDraft } from "@/context/deployment/types";
import type { HostingDomains } from "@repo/contracts";
import { useI18n } from "@/components/i18n-provider";
import { getApiErrorMessage, projectsApi } from "@/lib/api";

export function useHostingDomains(id: string, enabled: boolean) {
  const { t } = useI18n();
  const copy = t.projectSettings.hostingDomains;
  const [site, setSite] = useState<HostingDomains>();
  const [error, setError] = useState("");
  const [retry, setRetry] = useState(0);
  const [open, setOpen] = useState(false);
  const [route, setRoute] = useState<HostingRouteDraft>({ id: "new", hostname: "" });
  const hostname = route.hostname?.trim().toLowerCase() ?? "";
  const [certificate, setCertificate] = useState("");
  const [formError, setFormError] = useState("");
  const [saving, setSaving] = useState(false);
  const [addedHost, setAddedHost] = useState("");
  const refresh = useCallback(() => setRetry((n) => n + 1), []);
  const version = useRef(0);
  const writing = useRef(false);
  const supersededRevision = useRef<string | undefined>(undefined);

  useEffect(() => {
    if (!enabled) return;
    const generation = ++version.current;
    let timeout: ReturnType<typeof setTimeout>;
    // A read started before a write must never be reused for its confirmation.
    const controller = new AbortController();
    let retries = retry ? 3 : 0;
    async function read() {
      if (version.current !== generation) return;
      try {
        const result = await projectsApi.getHostingDomains(id, controller.signal);
        if (version.current !== generation) return;
        if (result.revision === supersededRevision.current) {
          retries = 3;
          timeout = setTimeout(read, 5000);
          return;
        }
        supersededRevision.current = undefined;
        setSite(result);
        setError("");
        if (result.pending || (result.verification && result.verification.phase !== "failed")) {
          retries = 3;
          timeout = setTimeout(read, 5000);
        }
      } catch (err) {
        if (version.current !== generation) return;
        setError(getApiErrorMessage(err, copy.error));
        if (retries > 0) {
          retries--;
          timeout = setTimeout(read, 15000);
        }
      }
    }
    void read();
    return () => {
      version.current++;
      controller.abort();
      clearTimeout(timeout);
    };
  }, [id, enabled, retry, copy.error]);

  async function changeDomain(action: "attach" | "detach" | "primary" | "restore", name = hostname, revision = site?.revision) {
    if (!site || !revision || writing.current) return;
    writing.current = true;
    setSaving(true);
    setFormError("");
    try {
      const input = { hostname: name, revision };
      const result = action === "detach"
        ? await projectsApi.detachHostingDomain(id, input)
        : action === "primary"
          ? await projectsApi.setHostingPrimaryDomain(id, input)
          : await projectsApi.attachHostingDomain(id, action === "restore" ? input : {
              ...input,
              ...(route.dnsCredentialId && { dnsCredentialId: route.dnsCredentialId }),
              ...(route.replacement && { replacement: route.replacement }),
              ...(!route.dnsCredentialId && site.certificateSetup && certificate.trim() && { certificateRef: certificate.trim() }),
            });
      version.current++;
      supersededRevision.current = result.revision !== site.revision ? site.revision : undefined;
      setSite(result);
      setAddedHost(action === "attach" && !route.dnsCredentialId ? hostname : "");
      setRetry((n) => n + 1);
      setOpen(false);
      return true;
    } catch (err) {
      if (action !== "attach") setError(getApiErrorMessage(err, copy.error));
      else {
        setFormError(getApiErrorMessage(err, copy.error));
        setRetry((n) => n + 1);
      }
    } finally {
      writing.current = false;
      setSaving(false);
    }
  }

  async function retryVerification(hostname: string) {
    if (writing.current) return;
    writing.current = true;
    setSaving(true);
    setError("");
    try {
      const { phase } = await projectsApi.retryHostingDomainVerification(id, hostname);
      version.current++;
      if (phase) {
        setSite(current => {
          const check = current?.verification;
          if (!current || !check?.hostnames.includes(hostname)) return current;
          return { ...current, verification: { ...check, phase, detail: undefined, events: undefined } };
        });
      }
      refresh();
    } catch (err) {
      setError(getApiErrorMessage(err, copy.error));
    } finally {
      writing.current = false;
      setSaving(false);
    }
  }

  function toggleSetup() {
    if (saving) return;
    setRoute({ id: "new", hostname: "" });
    setCertificate("");
    setFormError("");
    setOpen((value) => !value);
  }

  return {
    site,
    error,
    refresh,
    open,
    toggleSetup,
    retryVerification,
    hostname,
    route,
    setRoute: (next: HostingRouteDraft) => {
      setRoute(next);
      setFormError("");
      if (next.hostname !== route.hostname || next.dnsCredentialId) setCertificate("");
    },
    certificate,
    setCertificate,
    formError,
    saving,
    attach: () => changeDomain("attach"),
    detach: (hostname: string, revision: string) => changeDomain("detach", hostname, revision),
    restore: () => site && changeDomain("restore", site.domain),
    makePrimary: (hostname: string) => changeDomain("primary", hostname),
    addedHost,
  };
}
