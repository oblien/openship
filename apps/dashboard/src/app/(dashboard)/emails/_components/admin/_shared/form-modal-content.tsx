"use client";

import { DnsReviewHeader } from "./dns-review-header";
import { getApiErrorCode, getApiErrorMessage } from "@/lib/api/client";
import { Icon as UiIcon } from "@repo/ui/icons";

/**
 * Form scaffold for create/edit modals.
 *
 * IMPORTANT: useModal's `customContent` is rendered WITHOUT the default
 * `p-6` wrapper, so this component owns its own outer padding to match
 * what the rest of the dashboard's modals look like.
 *
 * Children = the form fields. Submit/cancel + inline error live in the
 * footer. Submission is async + the submit button shows a spinner while
 * the call is in flight.
 */

import { useRef, useState, type FormEvent, type ReactNode } from "react";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import { useI18n } from "@/components/i18n-provider";

interface FormModalContentProps {
  title: string;
  icon?: ReactNode;
  className?: string;
  description?: string;
  scrollBody?: boolean;
  submitLabel: string;
  submittingLabel?: string;
  /** Style of the submit button. `danger` → red, default `primary` → theme. */
  submitVariant?: "primary" | "danger";
  onSubmit: () => Promise<void> | void;
  onCancel?: () => void;
  onDismiss?: () => void;
  cancelDisabled?: boolean;
  children: ReactNode;
  /** Initial error to surface (e.g. from a parent precheck). */
  initialError?: string;
  /** Disable submit (e.g. while a required field is empty). */
  disabled?: boolean;
  /** Override the cancel button's label (e.g. "Skip"). */
  cancelLabel?: string;
}

function useAdminFormSubmission({ onSubmit, disabled, initialError }: Pick<FormModalContentProps, "onSubmit" | "disabled" | "initialError">) {
  const { t } = useI18n();
  const [submitting, setSubmitting] = useState(false);
  const inFlight = useRef(false);
  const [error, setError] = useState<{ message: string; code: string | null } | null>(initialError ? { message: initialError, code: null } : null);

  const handle = async (e: FormEvent) => {
    if (e.target !== e.currentTarget) return;
    e.preventDefault();
    if (inFlight.current || disabled) return;
    inFlight.current = true;
    setError(null);
    setSubmitting(true);
    try {
      await onSubmit();
    } catch (err) {
      setError({ code: getApiErrorCode(err), message: getApiErrorMessage(err, t.emailsAdmin.shared.actionFailed, t.issues?.messages) });
    } finally {
      inFlight.current = false;
      setSubmitting(false);
    }
  };

  return { submitting, error: error?.message, code: error?.code, handle };
}

export function InlineAdminForm(props: FormModalContentProps & {
  reviewDomain?: string;
  verified?: boolean;
  status?: string;
  pendingMessage?(code: string): string | undefined;
  checkedAt?: string;
}) {
  const { t } = useI18n();
  const { submitting, error, code, handle } = useAdminFormSubmission(props);
  const pending = code ? props.pendingMessage?.(code) : undefined;
  const failed = !!error && !pending;
  const message = pending ?? error ?? props.status;
  const actions = <>
    {props.onCancel && <Button type="button" variant="ghost" onClick={props.onCancel} disabled={submitting || props.cancelDisabled}>
      {props.cancelLabel ?? t.emailsAdmin.shared.cancel}
    </Button>}
    <Button type="submit" disabled={submitting || props.disabled}>
      {submitting && <UiIcon name="spinner" className="motion-safe:animate-spin" />}
      {submitting ? props.submittingLabel ?? props.submitLabel : props.submitLabel}
    </Button>
  </>;
  const feedback = message && !submitting && (
    <div role={failed ? "alert" : "status"} className={cn(
      "flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 break-words text-sm text-muted-foreground",
      failed && "text-danger",
    )}>
      <UiIcon name={failed ? "warning" : "clock"} className="size-4 shrink-0" />
      <span>{message}</span>
      {!failed && props.checkedAt && <span className="text-xs">{props.checkedAt}</span>}
    </div>
  );
  return (
    <form onSubmit={handle} aria-label={props.title} aria-busy={submitting} className="min-w-0 space-y-5">
      {props.reviewDomain ? (
        <DnsReviewHeader title={props.title} verified={props.verified} actions={actions} status={feedback}
          domain={<bdi className="min-w-0 break-all rounded-lg bg-muted/60 px-2.5 py-1.5 text-sm">{props.reviewDomain}</bdi>} />
      ) : (
        <>
          <header className="flex flex-wrap items-center justify-between gap-4">
            <div className="min-w-0">
              <h2 className="text-xl font-medium tracking-tight">{props.title}</h2>
              {props.description && <p className="mt-1 break-words text-sm leading-relaxed text-muted-foreground">{props.description}</p>}
            </div>
            <div className="flex flex-wrap items-center gap-2">{actions}</div>
          </header>
          {feedback}
        </>
      )}
      <fieldset disabled={submitting} className="min-w-0 space-y-4">
        {props.children}
      </fieldset>
    </form>
  );
}

export function FormModalContent({
  title,
  icon,
  className,
  description,
  scrollBody,
  submitLabel,
  submittingLabel,
  submitVariant = "primary",
  onSubmit,
  onCancel,
  onDismiss,
  cancelDisabled,
  children,
  initialError,
  disabled,
  cancelLabel,
}: FormModalContentProps) {
  const { t } = useI18n();
  const { submitting, error, handle } = useAdminFormSubmission({ onSubmit, disabled, initialError });
  return (
    <form onSubmit={handle} aria-busy={submitting} className={cn("p-6 space-y-5", className)}>
      <div className={onDismiss ? "relative pe-9" : undefined}>
        {onDismiss && <button type="button" onClick={onDismiss} disabled={submitting || cancelDisabled}
          aria-label={t.chrome.window.close} className="absolute -top-1 end-0 grid size-8 place-items-center rounded-lg text-muted-foreground hover:bg-muted hover:text-foreground disabled:opacity-50">
          <UiIcon name="close" className="size-4" />
        </button>}
        <div className="flex min-w-0 items-center gap-3">
          {icon}
          <div className="min-w-0">
            <h3 className="text-lg font-semibold tracking-tight">{title}</h3>
            {description && <p className="mt-0.5 break-words text-sm leading-relaxed text-muted-foreground">{description}</p>}
          </div>
        </div>
      </div>

      <div className={cn("space-y-4", scrollBody && "min-h-0 overflow-y-auto overscroll-contain p-1 -m-1")}>{children}</div>

      {error && (
        <div role="alert" className="rounded-xl border border-danger-border bg-danger-bg px-3.5 py-2.5 text-sm text-danger">
          {error}
        </div>
      )}

      <div className="flex flex-wrap items-center justify-end gap-2 pt-1">
        {onCancel && <Button type="button" variant="ghost" onClick={onCancel} disabled={submitting || cancelDisabled}>
          {cancelLabel ?? t.emailsAdmin.shared.cancel}
        </Button>}
        <Button type="submit" variant={submitVariant === "danger" ? "destructive" : "default"} disabled={submitting || disabled}>
          {submitting && <UiIcon name="spinner" className="motion-safe:animate-spin" />}
          {submitting ? submittingLabel ?? submitLabel : submitLabel}
        </Button>
      </div>
    </form>
  );
}

/**
 * Labelled field wrapper. Used for every input row in admin forms so the
 * label / hint text contrast stays consistent with the rest of the
 * dashboard.
 */
export function Field({
  label,
  hint,
  children,
}: {
  label: string;
  hint?: string;
  children: ReactNode;
}) {
  return (
    <label className="block">
      <span className="block text-sm font-medium text-foreground mb-1.5">
        {label}
      </span>
      {children}
      {hint && (
        <span className="block text-xs text-muted-foreground mt-1.5 leading-relaxed">
          {hint}
        </span>
      )}
    </label>
  );
}

/** Canonical input styling - matches the dashboard's other text inputs. */
export const inputClassName =
  "w-full px-3 py-2 text-sm rounded-xl border border-border bg-background text-foreground placeholder:text-muted-foreground/60 focus:outline-none focus:ring-2 focus:ring-primary/40 focus:border-primary/60 transition-colors";
