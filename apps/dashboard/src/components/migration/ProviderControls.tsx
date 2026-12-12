"use client";

import { useEffect, useId, useState } from "react";
import { validReplicaChange, type ProviderImport } from "@repo/core";
import { Icon } from "@repo/ui/icons";
import { useI18n, interpolate } from "@/components/i18n-provider";
import { Button } from "@/components/ui/button";
import { CustomSelect } from "@/components/ui/CustomSelect";
import { Input } from "@/components/ui/input";
import { Modal } from "@/components/ui/Modal";
import { invalidateProjectCaches } from "@/hooks/useProjectEndpoints";
import { getApiErrorMessage } from "@/lib/api/client";
import { providerImportApi } from "@/lib/api/provider-import";

type Review = Awaited<ReturnType<typeof providerImportApi.controls>>;
type Props = {
  id: string;
  link: ProviderImport;
  disabled: boolean;
  onRefresh: (link: ProviderImport) => void;
};

export function ProviderControls({ id, link, disabled, onRefresh }: Props) {
  const { t } = useI18n();
  const copy = t.migration.linked;
  const [open, setOpen] = useState(false);
  const [service, setService] = useState(link.ecs?.services[0]?.name);
  const [review, setReview] = useState<Review>();
  const [index, setIndex] = useState(0);
  const [value, setValue] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [submitted, setSubmitted] = useState(false);
  const [unverified, setUnverified] = useState(false);
  const field = useId();
  const scope = { projectId: id, identity: link.identity, ...(service && { service }) };
  const current = review?.controls[index];
  useEffect(() => {
    if (!open || submitted) return;
    let active = true;
    setReview(undefined);
    setError("");
    setIndex(0);
    setValue("");
    void providerImportApi
      .controls({ projectId: id, identity: link.identity, ...(service && { service }) })
      .then(
        (data) => {
          if (active) setReview(data);
        },
        (err) => {
          if (active) setError(getApiErrorMessage(err, copy.failed));
        },
      );
    return () => {
      active = false;
    };
  }, [open, id, link.identity, service, submitted, copy.failed]);
  const valid =
    current &&
    (current.kind === "release"
      ? current.choices?.some((c) => c.id === value)
      : current.kind === "scale"
        ? validReplicaChange(value, current.current)
        : true);
  async function apply() {
    if (!valid || !current || !review || busy || submitted) return;
    setBusy(true);
    setSubmitted(true);
    try {
      const result = await providerImportApi.change({
        ...scope,
        kind: current.kind,
        target: current.target,
        ...(value && { value }),
        proof: review.proof,
        confirmed: true,
      });
      const [sync] = await Promise.allSettled([providerImportApi.refresh(scopeForRefresh())]);
      setUnverified(sync.status === "rejected");
      onRefresh(sync.status === "fulfilled" ? sync.value : result);
      setOpen(false);
    } catch (err) {
      setError(getApiErrorMessage(err, copy.checkStatus));
    } finally {
      invalidateProjectCaches(id);
      setBusy(false);
    }
  }
  function scopeForRefresh() {
    return { projectId: id, identity: link.identity };
  }
  return (
    <>
      <Button
        className="w-full"
        disabled={disabled || busy}
        onClick={() => {
          setError("");
          setSubmitted(false);
          setReview(undefined);
          setOpen(true);
        }}
      >
        <Icon name="sliders" />
        {copy.manage}
      </Button>
      {link.change && (
        <div
          className="space-y-1 break-words text-xs leading-5 text-muted-foreground"
          role="status"
        >
          <p>{link.change.status === "accepted" ? copy.submitted : copy.checkStatus}</p>
          <p>
            {copy[link.change.kind]} · {link.change.target}
            {link.change.value && " → " + link.change.value}
          </p>
          {unverified && <p>{copy.checkStatus}</p>}
        </div>
      )}
      <Modal
        isOpen={open}
        onClose={() => setOpen(false)}
        closable={!busy}
        width="500px"
        maxWidth="94vw"
      >
        <div className="max-h-[84dvh] space-y-5 overflow-y-auto p-6">
          <div className="space-y-1 pe-6">
            <h2 className="text-lg font-semibold">{copy.manage}</h2>
            <p className="break-all text-sm text-muted-foreground">
              {link.name}
              {link.region && " · " + link.region}
            </p>
          </div>
          {link.ecs && (
            <div className="space-y-1.5">
              <label className="text-sm font-medium" htmlFor={field}>
                {copy.service}
              </label>
              <CustomSelect
                id={field}
                variant="filled"
                disabled={submitted}
                value={service ?? ""}
                onChange={(name) => {
                  setReview(undefined);
                  setService(name);
                }}
                options={link.ecs.services.map((s) => ({ value: s.name, label: s.name }))}
              />
            </div>
          )}
          {error ? (
            <p role="alert" className="text-sm text-danger">
              {error}
            </p>
          ) : !review ? (
            <p role="status" className="text-sm text-muted-foreground">
              {copy.syncing}
            </p>
          ) : !current ? (
            <p className="text-sm text-muted-foreground">{copy.unavailable}</p>
          ) : (
            <>
              <div className="space-y-2">
                {review.controls.map((control, i) => (
                  <button
                    key={control.kind + ":" + control.target}
                    type="button"
                    disabled={busy}
                    aria-pressed={index === i}
                    className={`flex w-full items-center justify-between gap-3 rounded-xl p-3 text-start text-sm ${index === i ? "bg-muted ring-1 ring-foreground" : "bg-card hover:bg-muted"}`}
                    onClick={() => {
                      if (i !== index) {
                        setIndex(i);
                        setValue("");
                      }
                    }}
                  >
                    <span className="min-w-0">
                      <span className="block font-medium">{copy[control.kind]}</span>
                      <span className="mt-1 block break-all text-xs text-muted-foreground">
                        {control.target} · {control.current}
                      </span>
                    </span>
                    {index === i && <Icon name="check" className="size-4 shrink-0" />}
                  </button>
                ))}
              </div>
              {current.kind === "scale" && (
                <div className="space-y-1.5">
                  <label htmlFor={field + "-replicas"} className="text-sm font-medium">
                    {copy.replicas}
                  </label>
                  <Input
                    type="number"
                    disabled={busy}
                    min={1}
                    max={100}
                    id={field + "-replicas"}
                    value={value}
                    placeholder={current.current}
                    onChange={(e) => setValue(e.target.value)}
                  />
                </div>
              )}
              {current.choices && (
                <CustomSelect
                  variant="filled"
                  disabled={busy}
                  value={value}
                  placeholder={copy.revision}
                  onChange={setValue}
                  options={current.choices.map((v) => ({
                    value: v.id,
                    label: v.id,
                    description: v.detail,
                  }))}
                />
              )}
              <p className="text-sm leading-relaxed text-muted-foreground">
                {interpolate(copy.impact, { name: current.target })}{" "}
                {copy[`${current.kind}Hint` as const]}
              </p>
            </>
          )}
          <div className="flex flex-wrap justify-end gap-2">
            <Button variant="ghost" disabled={busy} onClick={() => setOpen(false)}>
              {t.migration.wizard.cancel}
            </Button>
            {current && !error && (
              <Button disabled={!valid || busy || submitted} onClick={() => void apply()}>
                {busy ? <Icon name="spinner" className="animate-spin" /> : null}
                {copy.applyLive}
              </Button>
            )}
          </div>
        </div>
      </Modal>
    </>
  );
}
