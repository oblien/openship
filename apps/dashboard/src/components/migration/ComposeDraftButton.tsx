"use client";

import { useId, useState } from "react";
import { useRouter } from "next/navigation";
import type { ProviderReviewInput } from "@repo/contracts";
import { ecsComposeDraft } from "@repo/core";
import { Icon } from "@repo/ui/icons";
import { useI18n } from "@/components/i18n-provider";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { CustomSelect } from "@/components/ui/CustomSelect";
import { Modal } from "@/components/ui/Modal";
import { providerImportApi } from "@/lib/api/provider-import";
import { getApiErrorMessage } from "@/lib/api/client";
import { invalidateSidebarNavCounts } from "@/lib/sidebar-nav-counts";
import { projectConfigurationHref } from "@/utils/repoSlug";
import { ComposeDraftSummary } from "./EcsReview";

type Review = Awaited<ReturnType<typeof providerImportApi.review>>;
export function ComposeDraftButton({
  source,
  name,
  disabled,
  review,
  administrator,
}: {
  source: ProviderReviewInput;
  name: string;
  disabled: boolean;
  review?: Review;
  administrator?: boolean;
}) {
  const { t } = useI18n();
  const copy = t.migration.linked;
  const field = useId();
  const router = useRouter();
  const [draftName, setName] = useState("");
  const [current, setReview] = useState<Review>();
  const [busy, setBusy] = useState(false);
  const [open, setOpen] = useState(false);
  const [error, setError] = useState("");
  const ecs = current?.deployment.ecs;
  const [choices, setChoices] = useState(new Map<string, string>());
  const multi = ecs?.services.filter((service) => service.containers.length > 1) ?? [];
  const draft = ecs && ecsComposeDraft(ecs, choices);
  async function inspect(refresh = false) {
    if (busy) return;
    setOpen(true);
    if (!refresh) setName(name.slice(0, 100));
    setBusy(true);
    setReview(undefined);
    setChoices(new Map());
    setError("");
    try {
      setReview(!refresh && review ? review : await providerImportApi.review(source));
    } catch (cause) {
      setError(getApiErrorMessage(cause, copy.failed));
    } finally {
      setBusy(false);
    }
  }
  async function create() {
    if (!current?.proof || busy) return;
    setBusy(true);
    setError("");
    try {
      const containers = Array.from(choices, ([service, container]) => ({ service, container }));
      const result = await providerImportApi.import({
        ...source,
        name: draftName.trim(),
        asDraft: true,
        ...(containers.length && { containers }),
        proof: current.proof,
      });
      invalidateSidebarNavCounts();
      router.push(projectConfigurationHref(result.projectId));
    } catch (cause) {
      setError(getApiErrorMessage(cause, copy.saveFailed));
      setBusy(false);
    }
  }
  return (
    <>
      <Button
        className="w-full"
        variant="secondary"
        disabled={disabled || busy}
        onClick={() => void inspect()}
      >
        <Icon name="layers" />
        {copy.convert}
      </Button>
      <Modal
        isOpen={open}
        onClose={() => setOpen(false)}
        closable={!busy}
        width="540px"
        maxWidth="94vw"
      >
        <div className="max-h-[84dvh] space-y-5 overflow-y-auto p-6">
          <h2 className="pe-6 text-lg font-semibold">{copy.convert}</h2>
          <div className="space-y-1.5">
            <label htmlFor={field} className="text-sm font-medium">
              {t.migration.wizard.projectName}
            </label>
            <Input
              id={field}
              variant="filled"
              maxLength={100}
              value={draftName}
              onChange={(event) => setName(event.target.value)}
              disabled={busy}
            />
          </div>
          {!!multi.length && (
            <div className="space-y-3">
              <p className="text-sm leading-relaxed text-muted-foreground">{copy.sidecars}</p>
              {multi.map((service) => (
                <div key={service.id} className="space-y-1.5">
                  <label htmlFor={field + service.name} className="break-all text-sm font-medium">
                    {service.name}
                  </label>
                  <CustomSelect
                    id={field + service.name}
                    variant="filled"
                    disabled={busy}
                    value={choices.get(service.name) ?? ""}
                    placeholder={copy.appContainer}
                    onChange={(value) => setChoices(new Map(choices).set(service.name, value))}
                    options={service.containers.map((c) => ({
                      value: c.name,
                      label: c.name,
                      description: c.image,
                    }))}
                  />
                </div>
              ))}
            </div>
          )}
          {draft ? (
            <ComposeDraftSummary draft={draft} region={source.region} />
          ) : (
            busy && (
              <p role="status" className="text-sm text-muted-foreground">
                {copy.loading}
              </p>
            )
          )}
          {administrator === false && <p className="text-sm text-warning">{copy.admin}</p>}
          {error && (
            <div className="flex flex-wrap items-center justify-between gap-2">
              <p role="alert" className="text-sm text-danger">
                {error}
              </p>
              <Button
                variant="secondary"
                size="sm"
                disabled={busy}
                onClick={() => void inspect(true)}
              >
                {copy.refresh}
              </Button>
            </div>
          )}
          <div className="flex flex-wrap justify-end gap-2">
            <Button variant="ghost" disabled={busy} onClick={() => setOpen(false)}>
              {t.migration.wizard.cancel}
            </Button>
            <Button
              onClick={() => void create()}
              disabled={
                busy ||
                administrator === false ||
                !current?.proof ||
                !draftName.trim() ||
                !draft ||
                !!draft.issues.length ||
                !!draft.configurationIssue
              }
            >
              {busy && <Icon name="spinner" className="animate-spin" />}
              {copy.createDraft}
            </Button>
          </div>
        </div>
      </Modal>
    </>
  );
}
