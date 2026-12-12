"use client";

import { reportCaughtError as observeCaughtError } from "@repo/core/diagnostics";
import { ENV_PHASES, type EnvPhase } from "@repo/core";
import { FeatureIllustration } from "@repo/ui/illustrations";
import { Button, buttonVariants } from "@/components/ui/button";
import { Tabs } from "@/components/ui/Tabs";
import DropdownMenu from "@/components/ui/DropdownMenu";
import { Icon as UiIcon, type IconName } from "@repo/ui/icons";
import { Input } from "@/components/ui/input";

import React, { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import { ENV_MASK, isMaskedValue, looksLikeSecretKey } from "@repo/core";
import { useOptionalDeployment } from "@/context/DeploymentContext";
import { useToast } from "@/context/ToastContext";
import { useI18n, interpolate } from "@/components/i18n-provider";
import type { Dictionary } from "@/i18n";
import type { EnvironmentVariableRow } from "./types";
import { EnvironmentTextEditor, useEnvironmentTextDraft } from "./EnvironmentTextEditor";
import { useDemoMode } from "@/lib/demo-mode";
import { mergeEnvironmentImport } from "@/lib/environment-text";
import { parseDotenv, serializeDotenv } from "@/lib/dotenv";
import { isEnvironmentValueMissing, type EnvironmentVariableMeta } from "./environment-resolution";

// #336: env values arrive masked as ENV_MASK (shared with the API via @repo/core
// so the exact sentinel can't drift). A masked row keeps the sentinel in state —
// a save round-trips it and the backend restores the stored secret; "show
// values" reveals real values into a display-only overlay; editing a revealed
// row replaces the sentinel with the typed value.
export type { EnvironmentVariableRow } from "./types";

interface EnvironmentVariablesPropsOptional {
  mode?: "deploy" | "settings";
  showEditControls?: boolean;
  onTextDraftPendingChange?: (pending: boolean) => void;
  showPhase?: boolean;
  isEditingMode?: boolean;
  setIsEditingMode?: (editing: boolean) => void;
  onSave?: () => void;
  onCancel?: () => void;
  hasChanges?: boolean;
  isSaving?: boolean;
  showSettingsActions?: boolean;
  /** When true, removes the outer card surface and inner divider for embedding. */
  borderless?: boolean;
  /** When true, the body (paste zone + variable list) starts hidden and a
   *  chevron toggle is added to the header. Paste / upload actions
   *  auto-expand so the operator sees the parsed result land. The header
   *  itself - including Paste .env and Upload .env - stays visible at all
   *  times so the primary affordances aren't hidden behind the chevron. */
  collapsible?: boolean;
  /** Hosts that already title the section — the compose / migration env modals,
   *  whose own header carries the service name, "Environment variables" and the
   *  count — hide the panel's icon + title so it isn't stated twice. */
  hideTitle?: boolean;
  headerStart?: React.ReactNode;
  // For settings mode - external env vars
  envVars?: EnvironmentVariableRow[];
  envMeta?: Record<string, EnvironmentVariableMeta>;
  onEnvVarsChange?: (envVars: EnvironmentVariableRow[]) => void;
  /**
   * Whether to show the secret toggle button on each row.
   * When true, operators can explicitly mark/unmark variables as secret.
   */
  showSecretToggle?: boolean;
  /**
   * #336: fetch the REAL (unmasked) values for EXACTLY `keys` — one row's eye
   * asks for that one key; "Show values" and "Download .env" ask for all masked keys.
   * Never a "give me everything" call: the API requires the key names, so a
   * single reveal discloses a single secret. When provided and any row is masked
   * (`••••••••`), the reveal affordances appear. Omit when there's no reveal
   * source (for example, rows the user typed) — masked rows then have no reveal.
   */
  onReveal?: (keys: string[]) => Promise<Record<string, string>>;
}

const EnvironmentVariables: React.FC<EnvironmentVariablesPropsOptional> = ({
  mode = "deploy",
  showEditControls = true,
  onTextDraftPendingChange,
  showPhase = false,
  isEditingMode: externalIsEditingMode,
  showSecretToggle = false,
  setIsEditingMode: externalSetIsEditingMode,
  onSave,
  onCancel,
  isSaving = false,
  showSettingsActions = true,
  borderless = false,
  collapsible = false,
  hideTitle = false,
  headerStart,
  envVars: externalEnvVars,
  envMeta,
  onEnvVarsChange,
  onReveal,
}) => {
  const demoMode = useDemoMode();
  const deployment = useOptionalDeployment();
  const { showToast } = useToast();
  const { t } = useI18n();
  const ev = t.importProject.environmentVariables;
  const fileInputRef = useRef<HTMLInputElement>(null);
  const pasteZoneRef = useRef<HTMLDivElement>(null);
  const [isDragging, setIsDragging] = useState(false);
  const [isDownloading, setIsDownloading] = useState(false);
  const downloadInFlight = useRef(false);
  const [internalIsEditingMode, setInternalIsEditingMode] = useState(mode === "deploy");
  // Body starts hidden when `collapsible` is set. Auto-expanded by the
  // paste / upload handlers below so the user sees parsed rows land
  // without an extra click.
  const [expanded, setExpanded] = useState(false);

  // Use external state if provided, otherwise use internal state
  const isEditingMode =
    externalIsEditingMode !== undefined ? externalIsEditingMode : internalIsEditingMode;
  const setIsEditingMode = externalSetIsEditingMode || setInternalIsEditingMode;

  // Use external env vars in settings mode, deployment context in deploy mode
  if (mode === "deploy" && !deployment) {
    throw new Error("EnvironmentVariables in deploy mode must be used within DeploymentProvider");
  }

  const allRows: EnvironmentVariableRow[] =
    mode === "settings" ? (externalEnvVars ?? []) : (deployment?.config.envVars ?? []);

  const writeRows =
    mode === "settings" && onEnvVarsChange
      ? onEnvVarsChange
      : (newVars: EnvironmentVariableRow[]) => deployment?.updateConfig({ envVars: newVars });

  // Each tab edits a view of the same project draft. Untagged persisted rows are shared.
  const [selectedPhase, setActivePhase] = useState<EnvPhase>(() =>
    ENV_PHASES.find(phase => allRows.some(row => (row.phase ?? "both") === phase)) ?? "both"
  );
  const activePhase = showPhase ? selectedPhase : "both";
  const tabId = useId();
  const panelId = showPhase ? tabId + "-panel-" + activePhase : tabId + "-editor";
  const currentEnvVars = useMemo(() => showPhase
    ? allRows.filter(row => (row.phase ?? "both") === activePhase)
    : allRows, [allRows, showPhase, activePhase]);

  const otherScopeByKey = useMemo(() => new Map(showPhase
    ? allRows.filter(row => (row.phase ?? "both") !== activePhase)
        .map(row => [row.key.trim(), row.phase ?? "both"] as const)
    : []), [allRows, activePhase, showPhase]);
  const scopeConflict = (key: string) => {
    const phase = key.trim() ? otherScopeByKey.get(key.trim()) : undefined;
    return phase && interpolate(ev.scopeConflict, { key, scope: ev.phase[phase] });
  };

  const updateEnvVars = (rows: EnvironmentVariableRow[]) => {
    if (!showPhase) return writeRows(rows);
    const others = allRows.filter(row => (row.phase ?? "both") !== activePhase);
    writeRows([...others, ...rows.map(row => (row.phase ?? "both") === activePhase ? row : { ...row, phase: activePhase })]);
  };

  const addEnvVar = useCallback((atTop = false) => {
    // Default visible so you can see what you type; the eye toggles to hide.
    const row = { key: "", value: "", visible: true };
    const newEnvVars = atTop ? [row, ...currentEnvVars] : [...currentEnvVars, row];
    updateEnvVars(newEnvVars);
    setExpanded(true);
    if (atTop) {
      requestAnimationFrame(() => {
        pasteZoneRef.current?.querySelector<HTMLInputElement>('[data-env-index="0"] input')?.focus();
      });
    }
    // Auto-enable editing mode when adding in settings mode
    if (mode === "settings") {
      setIsEditingMode(true);
    }
  }, [currentEnvVars, updateEnvVars, mode, setIsEditingMode]);

  const removeEnvVar = useCallback(
    (index: number) => {
      if (currentEnvVars[index]?.removalDisabled) return;
      const newEnvVars = currentEnvVars.filter((_, i) => i !== index);
      updateEnvVars(newEnvVars);
    },
    [currentEnvVars, updateEnvVars],
  );

  const updateEnvVar = useCallback(
    (index: number, field: keyof (typeof currentEnvVars)[0], value: string | boolean) => {
      const newEnvVars = currentEnvVars.map((env, i) =>
        i === index ? { ...env, [field]: value } : env,
      );
      updateEnvVars(newEnvVars);
    },
    [currentEnvVars, updateEnvVars],
  );

  const toggleSecret = useCallback(
    (index: number) => {
      const env = currentEnvVars[index];
      if (!env) return;
      const currentSecret = env.isSecret ?? looksLikeSecretKey(env.key);
      const nextSecret = !currentSecret;
      const newEnvVars = currentEnvVars.map((item, i) =>
        i === index ? { ...item, isSecret: nextSecret, visible: !nextSecret } : item,
      );
      updateEnvVars(newEnvVars);
    },
    [currentEnvVars, updateEnvVars],
  );

  // #336: display-only overlay of revealed real values (keyed by env key). Kept
  // out of `currentEnvVars` on purpose: the row value stays the mask sentinel
  // until the user actually edits it, so revealing never marks the form dirty
  // and a save still round-trips the sentinel (backend keeps the stored secret).
  // Fills in per key — a row's eye only ever puts THAT row's secret in here.
  const [revealedValues, setRevealedValues] = useState<Record<string, string>>({});
  // Which masked rows are currently SHOWN as text, keyed by env key — a local
  // overlay, NOT the row's `visible` field. A masked row's value is a sentinel, so
  // its visibility is a pure display concern; routing it through `updateEnvVars`
  // would (a) mark the form dirty and (b) silently drop in the migration editor,
  // whose Record<string,string> bridge (envToRows/rowsToEnv) can't carry `visible`.
  // Keeping it here makes the eye work identically in every host.
  const [shownKeys, setShownKeys] = useState<Set<string>>(() => new Set());
  const [revealingKeys, setRevealingKeys] = useState<Set<string>>(() => new Set());
  const maskedKeys = currentEnvVars
    .filter((env) => env.preserveValue || isMaskedValue(env.value))
    .map((env) => env.key);
  const hasMaskedRow = maskedKeys.length > 0;
  // Every masked row shown → the header flips to "Hide values". Until then it
  // reads "Show values" and fetches whatever is still hidden, so the pair is
  // monotone: show-all → hide-all, with no dead end after a single row's eye.
  const allShown = hasMaskedRow && maskedKeys.every((key) => shownKeys.has(key));

  // Fetch plaintext for EXACTLY `keys`, minus what's already in the overlay. The
  // ref holds one in-flight promise per key, so a rapid double-click — or the
  // header racing a row's eye — shares a request instead of re-asking the server
  // for the same secret. Rejects (after toasting) so callers bail without
  // surfacing a second error; resolves null when no reveal source is wired.
  const inFlightRef = useRef<Map<string, Promise<Record<string, string> | null>>>(new Map());
  const ensureRevealed = useCallback(
    async (keys: string[]): Promise<Record<string, string> | null> => {
      if (!onReveal) return null;
      const known: Record<string, string> = {};
      const pending: Promise<Record<string, string> | null>[] = [];
      const toFetch: string[] = [];
      for (const key of keys) {
        // hasOwn, not `in`: an env var named `constructor` would otherwise "hit"
        // the overlay and hand back a function off Object.prototype.
        if (Object.hasOwn(revealedValues, key)) known[key] = revealedValues[key];
        else {
          const inFlight = inFlightRef.current.get(key);
          if (inFlight) pending.push(inFlight);
          else toFetch.push(key);
        }
      }
      if (toFetch.length > 0) {
        const request: Promise<Record<string, string> | null> = onReveal(toFetch)
          .then((vals) => {
            const currentKeys = toFetch.filter((key) => inFlightRef.current.get(key) === request);
            if (currentKeys.length === 0) return null;
            const currentValues = Object.fromEntries(
              currentKeys.filter((key) => Object.hasOwn(vals, key)).map((key) => [key, vals[key]]),
            );
            setRevealedValues((prev) => ({ ...prev, ...currentValues }));
            return currentValues;
          })
          .catch((err) => {
            if (!toFetch.some((key) => inFlightRef.current.get(key) === request)) return null;
            showToast(ev.reveal?.error ?? "Failed to reveal values", "error", ev.toast.title);
            throw err;
          })
          .finally(() => {
            const finished = toFetch.filter((key) => inFlightRef.current.get(key) === request);
            if (finished.length === 0) return;
            for (const key of finished) inFlightRef.current.delete(key);
            setRevealingKeys((prev) => {
              const next = new Set(prev);
              for (const key of finished) next.delete(key);
              return next;
            });
          });
        for (const key of toFetch) inFlightRef.current.set(key, request);
        setRevealingKeys((prev) => new Set([...prev, ...toFetch]));
        pending.push(request);
      }
      if (pending.length === 0) return known;
      const results = await Promise.all(pending);
      if (Object.keys(known).length === 0 && results.every((value) => value === null)) return null;
      return Object.assign(known, ...results);
    },
    [revealedValues, onReveal, showToast, ev],
  );

  // Reveal `keys` and show exactly the ones that came back. A key the source no
  // longer has stays masked — displaying the sentinel as "plaintext" would be a
  // lie — and the operator gets the error toast.
  const revealAndShow = useCallback(
    async (keys: string[]) => {
      const vals = await ensureRevealed(keys).catch((diagnosticFailure) => { observeCaughtError(diagnosticFailure, "dashboard/components/import-project/EnvironmentVariables"); return null; });
      if (!vals) return;
      const got = keys.filter((key) => Object.hasOwn(vals, key));
      if (got.length < keys.length) {
        showToast(ev.reveal?.error ?? "Failed to reveal values", "error", ev.toast.title);
      }
      if (got.length > 0) setShownKeys((prev) => new Set([...prev, ...got]));
    },
    [ensureRevealed, showToast, ev],
  );

  // Drop plaintext for `keys` from the overlay as they're hidden, so a revealed
  // secret doesn't linger in component state after the operator hides it. Showing
  // it again re-fetches (per key) — one round trip is worth not holding it.
  const hideKeys = useCallback((keys: string[]) => {
    const dropped = new Set(keys);
    for (const key of keys) inFlightRef.current.delete(key);
    setRevealingKeys((prev) => new Set([...prev].filter((key) => !dropped.has(key))));
    setShownKeys((prev) => new Set([...prev].filter((key) => !dropped.has(key))));
    setRevealedValues((prev) =>
      Object.fromEntries(Object.entries(prev).filter(([key]) => !dropped.has(key))),
    );
  }, []);

  // A revealed value belongs to the saved row it was fetched for. Editing,
  // renaming, deleting, or replacing that row invalidates both its plaintext
  // overlay and any pending lookup before a save can mask the new value again.
  const revealRows = useRef(currentEnvVars);
  useEffect(() => {
    const current = new Map(currentEnvVars.map((row) => [row.key, row]));
    const changed = revealRows.current.filter((previous) => {
      const row = current.get(previous.key);
      return (
        !row ||
        row.value !== previous.value ||
        row.sourceId !== previous.sourceId ||
        row.originalKey !== previous.originalKey ||
        row.preserveValue !== previous.preserveValue
      );
    });
    revealRows.current = currentEnvVars;
    if (changed.length > 0) hideKeys(changed.map((row) => row.key));
  }, [currentEnvVars, hideKeys]);

  useEffect(() => () => { inFlightRef.current.clear(); }, []);

  // The per-row eye. A masked row holds only the sentinel, so showing it fetches
  // THAT key's real value (nothing else) into the overlay. A plaintext row (new /
  // already-typed) is the plain local password/text flip on its own `visible` field.
  const toggleEnvVisibility = useCallback(
    async (index: number) => {
      const target = currentEnvVars[index];
      if (!target) return;
      if (target.preserveValue || isMaskedValue(target.value)) {
        if (shownKeys.has(target.key)) hideKeys([target.key]);
        else await revealAndShow([target.key]);
        return;
      }
      updateEnvVars(
        currentEnvVars.map((env, i) => (i === index ? { ...env, visible: !env.visible } : env)),
      );
    },
    [currentEnvVars, updateEnvVars, shownKeys, hideKeys, revealAndShow],
  );

  // Header "Show values" / "Hide values": an explicit bulk action. Hiding
  // clears the overlay so nothing is left exposed.
  const toggleRevealAll = useCallback(async () => {
    if (allShown) {
      hideKeys(maskedKeys);
      return;
    }
    await revealAndShow(maskedKeys);
  }, [allShown, maskedKeys, hideKeys, revealAndShow]);

  const handleKeyChange = (index: number, value: string) => {
    // Keep preserveValue until the VALUE is actually edited. The env planner
    // can then reject a masked-secret rename/classification change instead of
    // mistaking the blank display value for the user's intent.
    updateEnvVars(
      currentEnvVars.map((env, i) =>
        i === index ? { ...env, key: value } : env,
      ),
    );
  };

  const handleValueChange = (index: number, value: string) => {
    const row = currentEnvVars[index];
    if (row?.preserveValue) {
      updateEnvVars(
        currentEnvVars.map((env, i) =>
          i === index ? { ...env, value, preserveValue: false, visible: true } : env,
        ),
      );
      return;
    }
    // Editing a REVEALED row turns it into a plaintext row, which reads visibility
    // from its own `visible` flag instead of `shownKeys` — so carry the shown state
    // over, or the value the operator is typing flips back to dots mid-keystroke in
    // any host whose rows start `visible: false` (the migration wizard's do).
    if (row && isMaskedValue(row.value) && shownKeys.has(row.key)) {
      updateEnvVars(
        currentEnvVars.map((env, i) => (i === index ? { ...env, value, visible: true } : env)),
      );
      return;
    }
    updateEnvVar(index, "value", value);
  };

  const showEnvPasteResult = useCallback(
    (added: number, updated: number) => {
      const count = added + updated;
      if (!count) {
        showToast(ev.noImportChanges, "info", ev.toast.title);
        return;
      }
      const parts: string[] = [];
      if (added > 0) parts.push(interpolate(ev.toast.added, { count: String(added) }));
      if (updated > 0) parts.push(interpolate(ev.toast.updated, { count: String(updated) }));
      const detail = parts.length ? ` (${parts.join(", ")})` : "";

      showToast(
        interpolate(count === 1 ? ev.toast.pastedOne : ev.toast.pastedOther, {
          count: String(count),
          detail,
        }),
        "success",
        ev.toast.title,
      );
    },
    [showToast, ev],
  );

  const maybeAutoApplyDetectedPort = useCallback(
    (parsedVars: EnvironmentVariableRow[]) => {
      if (mode !== "deploy" || !deployment?.config.options.hasServer) {
        return;
      }

      const detectedPort = detectContainerPort(parsedVars);
      if (!detectedPort) {
        return;
      }

      const currentPort = deployment.config.options.productionPort.trim();
      const lastAutoDetectedPort = deployment.config.lastAutoDetectedEnvPort?.trim() || "";
      const canAutoApply =
        !deployment.config.productionPortTouched &&
        (currentPort === "" || currentPort === lastAutoDetectedPort || lastAutoDetectedPort === "");

      if (!canAutoApply || currentPort === detectedPort) {
        return;
      }

      deployment.updateConfig({
        lastAutoDetectedEnvPort: detectedPort,
        options: {
          ...deployment.config.options,
          productionPort: detectedPort,
        },
      });
      showToast(interpolate(ev.toast.portSet, { port: detectedPort }), "success", ev.toast.title);
    },
    [deployment, mode, showToast, ev],
  );

  const textToggleRef = useRef<HTMLButtonElement>(null);
  const text = useEnvironmentTextDraft(currentEnvVars, rows => {
    updateEnvVars(rows);
    if (activePhase !== "build") maybeAutoApplyDetectedPort(rows);
  }, rows => {
    const conflict = rows.find(row => otherScopeByKey.has(row.key));
    return conflict && scopeConflict(conflict.key);
  }, onTextDraftPendingChange);
  const editingText = isEditingMode && text.draft !== null;
  function toggleText() {
    if (editingText) text.finish();
    else {
      setExpanded(true);
      text.open();
    }
  }

  function selectPhase(phase: EnvPhase) {
    setExpanded(true);
    if (phase === activePhase) return;
    if (editingText) {
      if (!text.finish()) return;
      text.open(allRows.filter(row => (row.phase ?? "both") === phase));
    }
    setActivePhase(phase);
  }

  const scope = showPhase ? activePhase : undefined;
  const applyEnvText = (
    text: string, target: EnvPhase | undefined, source: "clipboard" | "file", emptyRow?: EnvironmentVariableRow,
  ) => {
    if (isSaving) return;
    const parsed = parseDotenv(text);
    if (!parsed.length) {
      showToast(source === "file" ? ev.invalidFile : ev.toast.clipboardInvalid, "error", ev.toast.title);
      return;
    }
    const result = mergeEnvironmentImport(allRows, parsed, target, source === "file", emptyRow);
    if (!result.ok) {
      showToast(interpolate(ev.scopeConflict, { key: result.key, scope: ev.phase[result.phase] }), "error", ev.toast.title);
      return;
    }
    if (result.changed.length) {
      writeRows(result.rows);
      maybeAutoApplyDetectedPort(result.changed);
    }
    showEnvPasteResult(result.added, result.updated);
    setIsEditingMode(true);
    setExpanded(true);
  };

  // A file or clipboard read can finish after a tab switch. Keep the initiating
  // scope and apply its result to the latest draft, including intervening edits.
  const importTarget = useRef<typeof applyEnvText | null>(null);
  useLayoutEffect(() => {
    importTarget.current = applyEnvText;
    return () => { importTarget.current = null; };
  });

  const handleContainerPaste = useCallback(
    (e: React.ClipboardEvent<HTMLDivElement>) => {
      if (!isEditingMode) return;

      const text = e.clipboardData.getData("text");
      if (!text) return;

      const target = e.target instanceof HTMLElement ? e.target : null;
      const isTextInputPaste = Boolean(
        target?.closest("input, textarea, [contenteditable='true']"),
      );

      if (!looksLikeEnvPaste(text, !isTextInputPaste)) {
        return;
      }

      e.preventDefault();

      const rowIndex = target ? getEnvRowIndexFromTarget(target) : undefined;
      applyEnvText(text, scope, "clipboard", rowIndex === undefined ? undefined : currentEnvVars[rowIndex]);
    },
    [applyEnvText, scope, currentEnvVars, isEditingMode],
  );

  const handlePasteFromClipboard = useCallback(async () => {
    // No early-return on isEditingMode: settings-mode now also exposes
    // Paste .env in the header and enters edit mode on click. The
    // explicit button press IS the operator's intent — gating on
    // isEditingMode here would early-return because the setIsEditingMode
    // call happens in the same tick and the state hasn't propagated yet.
    if (
      typeof navigator === "undefined" ||
      typeof window === "undefined" ||
      !window.isSecureContext ||
      !navigator.clipboard?.readText
    ) {
      showToast(ev.toast.clipboardUnavailable, "error", ev.toast.title);
      return;
    }

    try {
      const text = await navigator.clipboard.readText();
      if (!importTarget.current) return;

      if (!text.trim()) {
        showToast(ev.toast.clipboardEmpty, "error", ev.toast.title);
        return;
      }

      importTarget.current(text, scope, "clipboard");
    } catch (diagnosticFailure) {
      observeCaughtError(diagnosticFailure, "dashboard/components/import-project/EnvironmentVariables");
      showToast(ev.toast.clipboardBlocked, "error", ev.toast.title);
    }
  }, [scope, showToast, ev]);

  const handlePasteZoneClick = useCallback(
    (e: React.MouseEvent<HTMLDivElement>) => {
      if (!isEditingMode) return;

      const target = e.target as HTMLElement;
      if (target.closest("input, button, a, select, textarea, label")) {
        return;
      }

      pasteZoneRef.current?.focus();
    },
    [isEditingMode],
  );

  const importFiles = async (files: File[]) => {
    if (!files.length || isSaving) return;
    try {
      const contents = await Promise.all(files.map(file => file.text()));
      if (!importTarget.current) return;
      const content = contents.join("\n");
      if (editingText) text.appendFile(content);
      else importTarget.current(content, scope, "file");
    } catch {
      // diagnostics-ignore: The browser can revoke file access. Show the import error without logging file contents.
      showToast(ev.invalidFile, "error", ev.toast.title);
    }
  };

  const downloadableRows = currentEnvVars.filter((row) => row.key.trim());
  const handleDownload = async () => {
    if (downloadInFlight.current || isSaving || downloadableRows.length === 0) return;
    downloadInFlight.current = true;
    setIsDownloading(true);
    try {
      const keys = [
        ...new Set(
          downloadableRows
            .filter((row) => row.preserveValue || isMaskedValue(row.value))
            .map((row) => row.originalKey ?? row.key.trim()),
        ),
      ];
      // Download is an explicit reveal. Keep plaintext local to the export so
      // it neither exposes values in the form nor changes its saved-value masks.
      const revealed = keys.length > 0 && onReveal ? await onReveal(keys) : {};
      const rows = downloadableRows.map((row) => {
        let value: string | undefined = row.value;
        if (row.preserveValue || isMaskedValue(row.value)) {
          const key = row.originalKey ?? row.key.trim();
          value = Object.hasOwn(revealed, key) ? revealed[key] : undefined;
        }
        if (typeof value !== "string" || isMaskedValue(value)) {
          throw new Error("A saved environment value could not be retrieved");
        }
        return { key: row.key, value };
      });
      const blob = new Blob([serializeDotenv(rows)], { type: "text/plain;charset=utf-8" });
      const url = URL.createObjectURL(blob);
      const link = document.createElement("a");
      link.href = url;
      link.download = scope && scope !== "both" ? ".env." + scope : ".env";
      document.body.appendChild(link);
      try {
        link.click();
      } finally {
        link.remove();
        setTimeout(() => URL.revokeObjectURL(url), 1000);
      }
    } catch (diagnosticFailure) {
      observeCaughtError(diagnosticFailure, "dashboard/components/import-project/EnvironmentVariables");
      showToast(ev.toast.downloadFailed, "error", ev.toast.title);
    } finally {
      downloadInFlight.current = false;
      setIsDownloading(false);
    }
  };

  // Check if a file is a .env file
  const isEnvFile = (file: File) => {
    const name = file.name.toLowerCase();
    return name === ".env" || name.startsWith(".env.") || name === "env" || name.startsWith("env.");
  };

  // Drag handlers
  const handleDragEnter = useCallback((e: React.DragEvent) => {
    e.preventDefault();
    e.stopPropagation();

    // Check if dragged items contain files
    if (e.dataTransfer.items && e.dataTransfer.items.length > 0) {
      setIsDragging(true);
    }
  }, []);

  const handleDragLeave = useCallback((e: React.DragEvent) => {
    e.preventDefault();
    e.stopPropagation();

    // Only set dragging to false if we're leaving the component entirely
    const rect = e.currentTarget.getBoundingClientRect();
    const x = e.clientX;
    const y = e.clientY;

    if (x <= rect.left || x >= rect.right || y <= rect.top || y >= rect.bottom) {
      setIsDragging(false);
    }
  }, []);

  const handleDragOver = useCallback((e: React.DragEvent) => {
    e.preventDefault();
    e.stopPropagation();
    // Set the drop effect
    e.dataTransfer.dropEffect = "copy";
  }, []);

  const handleDrop = useCallback(
    (e: React.DragEvent) => {
      e.preventDefault();
      e.stopPropagation();
      setIsDragging(false);

      const files = Array.from(e.dataTransfer.files);

      const accepted = files.filter(isEnvFile);
      if (accepted.length) void importFiles(accepted);
      else showToast(ev.invalidFile, "error", ev.toast.title);
    },
    [importFiles, ev, showToast],
  );

  const actionBtn = buttonVariants({ variant: "ghost", size: "sm" });
  const bodyVisible = !collapsible || expanded;
  const importActions = (
    <>
      <Button type="button" variant="secondary" size="sm" disabled={isSaving} onClick={() => {
        setIsEditingMode(true);
        void handlePasteFromClipboard();
      }}>
        <UiIcon name="clipboard" />{ev.pasteEnv}
      </Button>
      <Button type="button" variant="secondary" size="sm" disabled={isSaving} onClick={() => {
        fileInputRef.current?.click();
      }}>
        <UiIcon name="upload" />{ev.uploadEnv}
      </Button>
    </>
  );
  const downloadAction = (
    <button
      type="button"
      onClick={() => void handleDownload()}
      disabled={isDownloading || isSaving || downloadableRows.length === 0}
      className={actionBtn}
    >
      {isDownloading ? (
        <UiIcon name="spinner" className="size-3.5 animate-spin" />
      ) : (
        <UiIcon name="download" className="size-3.5" />
      )}
      {ev.downloadEnv}
    </button>
  );
  // With `hideTitle` the row can end up empty — don't render a bare 56px gap.
  const rowsVisible = bodyVisible && !editingText;
  const headerImports = !bodyVisible || !isEditingMode;
  const hasHeaderActions =
    mode === "settings" ||
    (mode === "deploy" && isEditingMode) ||
    (Boolean(onReveal) && hasMaskedRow) ||
    collapsible;

  return (
    <div className={borderless ? "" : "bg-card rounded-2xl"}>
      {(!hideTitle || hasHeaderActions) && (
        <div className="flex flex-wrap items-center justify-between gap-3 px-5 py-4">
          {headerStart}
          {!hideTitle && (
            <div className="flex min-w-0 items-center gap-3">
              <div className="size-9 shrink-0 rounded-xl bg-primary/10 flex items-center justify-center">
                <UiIcon name="key" className="size-[18px] text-primary" />
              </div>
              <div className="min-w-0">
                <p className="truncate text-sm font-medium text-foreground">{ev.title}</p>
                <p className="truncate text-xs text-muted-foreground">
                  {allRows.length === 0
                    ? ev.noneSet
                    : interpolate(
                        allRows.length === 1
                          ? t.importProject.counts.variableOne
                          : t.importProject.counts.variableOther,
                        { count: String(allRows.length) },
                      )}
                </p>
              </div>
            </div>
          )}
          <div className="ms-auto flex flex-wrap items-center justify-end gap-2">
            {isEditingMode && (
              <>
                {!editingText && (
                  <Button type="button" size="sm" onClick={() => addEnvVar(true)} disabled={isSaving}>
                    <UiIcon name="plus" />{ev.addVariable}
                  </Button>
                )}
                {editingText && text.dirty && (
                  <Button type="button" size="sm" variant="ghost" onClick={() => {
                    text.cancel();
                    textToggleRef.current?.focus();
                  }}>{ev.cancel}</Button>
                )}
                <Button ref={textToggleRef} type="button" size="sm"
                  variant={editingText ? "secondary" : "ghost"}
                  aria-controls={panelId}
                  aria-pressed={editingText}
                  disabled={isSaving}
                  onClick={toggleText}>
                  <UiIcon name={editingText ? "list" : "file-text"} />
                  {editingText ? text.dirty ? ev.textEditor.apply : ev.textEditor.rows : ev.textEditor.edit}
                </Button>
              </>
            )}
            {headerImports && importActions}
            {!editingText && (currentEnvVars.length > 0 || headerImports) && downloadAction}
            {mode === "settings" && !isEditingMode && (
              <button type="button" onClick={() => setIsEditingMode(true)} className={actionBtn}>
                <UiIcon name="edit" className="size-3.5" />{ev.edit}
              </button>
            )}
            {mode === "settings" && isEditingMode && showSettingsActions && !editingText && (
              <>
                <button type="button" onClick={onCancel} className={actionBtn}>{ev.cancel}</button>
                <button type="button" onClick={onSave} disabled={isSaving} aria-busy={isSaving}
                  className="h-8 rounded-lg bg-primary px-4 text-xs font-medium text-primary-foreground disabled:opacity-50">
                  {ev.saveChanges}
                </button>
              </>
            )}
            {/* Bulk reveal is available when a source is wired and something is masked. */}
            {!editingText && onReveal && hasMaskedRow && (
              <button
                type="button"
                onClick={() => void toggleRevealAll()}
                disabled={revealingKeys.size > 0}
                className={actionBtn}
                title={allShown ? ev.reveal?.hide : ev.reveal?.show}
              >
                {allShown ? <UiIcon name="eye-off" className="size-3.5" /> : <UiIcon name="eye" className="size-3.5" />}
                {allShown ? ev.reveal?.hide : ev.reveal?.show}
              </button>
            )}
            {collapsible && (
              <button
                type="button"
                onClick={() => {
                  if (!editingText || text.finish()) setExpanded(v => !v);
                }}
                className="flex size-8 items-center justify-center rounded-lg text-muted-foreground hover:text-foreground hover:bg-muted/50 transition-colors"
                aria-label={expanded ? ev.collapse : ev.expand}
              >
                {expanded ? <UiIcon name="chevron-up" className="size-4" /> : <UiIcon name="chevron-down" className="size-4" />}
              </button>
            )}
          </div>
        </div>
      )}

      <input
        ref={fileInputRef}
        type="file"
        accept=".env,.env.local,.env.build,.env.runtime,.env.production,.env.development,text/plain"
        onChange={event => {
          const files = Array.from(event.currentTarget.files ?? []);
          event.currentTarget.value = "";
          void importFiles(files);
        }}
        className="hidden"
      />

      {showPhase && (
        <Tabs
          className="mx-5"
          tabs={ENV_PHASES.map(key => ({
            key,
            label: ev.phase[key],
            count: allRows.filter(row => (row.phase ?? "both") === key).length,
          }))}
          value={activePhase}
          onChange={selectPhase}
          ariaLabel={ev.phase.label}
          idPrefix={tabId}
          size="sm"
        />
      )}
      {(bodyVisible || showPhase) && (
        <div
          ref={pasteZoneRef}
          hidden={!bodyVisible}
          role={showPhase ? "tabpanel" : undefined}
          id={panelId}
          aria-labelledby={showPhase ? tabId + "-tab-" + activePhase : undefined}
          className={`px-5 pb-5 space-y-3 pt-4 transition-all ${
            borderless || showPhase ? "rounded-b-xl" : "border-t border-border/50 rounded-b-2xl"
          } ${isDragging ? "ring-2 ring-primary/30 bg-primary/5" : ""}`}
          tabIndex={isEditingMode && !editingText ? 0 : -1}
          onDragEnter={handleDragEnter}
          onDragLeave={handleDragLeave}
          onDragOver={handleDragOver}
          onDrop={handleDrop}
          onPasteCapture={editingText ? undefined : handleContainerPaste}
          onClick={editingText ? undefined : handlePasteZoneClick}
          aria-label={showPhase ? undefined : ev.title}
        >
          {editingText && text.draft && (
            <EnvironmentTextEditor value={text.draft.text} onChange={text.edit}
              rows={text.draft.snapshot} disabled={isSaving} error={text.error} demoMode={demoMode} />
          )}
          {rowsVisible && text.error && <p role="alert" className="text-sm text-danger">{text.error}</p>}
          {rowsVisible && currentEnvVars.map((env, index) => {
            const resolution = getEnvResolutionState(
              envMeta?.[env.key],
              env.preserveValue ? ENV_MASK : env.value,
              t,
            );
            const conflict = scopeConflict(env.key);
            const inputStateClass = resolution?.inputClass ?? "";
            // #336: a masked row holds only the sentinel — the real value arrives in
            // the overlay when THAT key is revealed, and its visibility lives in
            // `shownKeys`. A plaintext row (new / typed) shows its own value and keeps
            // its own `visible` flag. Masked with no reveal source wired: no eye at
            // all, since the toggle could only ever display the sentinel as text.
            const masked = Boolean(env.preserveValue) || isMaskedValue(env.value);
            const showAsText = masked ? shownKeys.has(env.key) : env.visible;
            const displayValue =
              masked && Object.hasOwn(revealedValues, env.key)
                ? revealedValues[env.key]
                : env.preserveValue
                  ? ""
                  : env.value;
            const canToggleValue = !masked || Boolean(onReveal);
            const isSecret = env.isSecret ?? looksLikeSecretKey(env.key);
            return (
              <div key={index} data-env-index={index} className="space-y-1.5">
                {env.originLabel && (
                  <div className="text-xs text-muted-foreground">{env.originLabel}</div>
                )}
                {resolution && (
                  <div
                    className={`inline-flex items-center gap-1.5 rounded-md px-2 py-1 text-xs font-medium ${resolution.badgeClass}`}
                  >
                    <EnvResolutionIcon icon={resolution.icon} />
                    {resolution.label}
                  </div>
                )}
                <div className="flex flex-wrap items-center gap-2 sm:flex-nowrap">
                  <Input
                    dir="ltr"
                    variant="filled"
                    type="text"
                    value={env.key}
                    onChange={(e) => handleKeyChange(index, e.target.value)}
                    aria-invalid={Boolean(conflict)}
                    aria-describedby={conflict ? tabId + "-conflict-" + index : undefined}
                    placeholder="KEY"
                    readOnly={!isEditingMode || env.keyReadOnly}
                    className={`min-w-0 flex-none font-mono sm:w-auto sm:flex-1 ${
                      !isEditingMode ? "cursor-default" : ""
                    } ${inputStateClass}`}
                  />
                  <div dir="ltr" className="relative min-w-0 flex-1">
                    <Input
                      dir="ltr"
                      variant="filled"
                      type={showAsText ? "text" : "password"}
                      value={displayValue}
                      onChange={(e) => handleValueChange(index, e.target.value)}
                      placeholder={env.preserveValue ? ENV_MASK : ev.valuePlaceholder}
                      readOnly={!isEditingMode}
                      className={`pe-9 font-mono ${
                        !isEditingMode ? "cursor-default" : ""
                      } ${inputStateClass} ${demoMode ? "blur-[5px] select-none" : ""}`}
                    />
                    {canToggleValue && (
                      <button
                        onClick={() => void toggleEnvVisibility(index)}
                        disabled={revealingKeys.has(env.key)}
                        aria-busy={revealingKeys.has(env.key)}
                        aria-label={showAsText ? t.projectSettings.envVars.hideValue : t.projectSettings.envVars.showValue}
                        className="absolute end-2.5 top-1/2 -translate-y-1/2 text-muted-foreground/50 hover:text-muted-foreground transition-colors disabled:opacity-40"
                        type="button"
                      >
                        {revealingKeys.has(env.key) ? (
                          <UiIcon name="spinner" className="size-3.5 animate-spin" />
                        ) : showAsText ? (
                          <UiIcon name="eye-off" className="size-3.5" />
                        ) : (
                          <UiIcon name="eye" className="size-3.5" />
                        )}
                      </button>
                    )}
                  </div>

                  {showPhase && isEditingMode && !env.keyReadOnly && (
                    <DropdownMenu
                      triggerLabel={ev.phase.label + (env.key ? " · " + env.key : "")}
                      disabled={isSaving}
                      actions={ENV_PHASES.map(phase => ({
                        id: phase,
                        label: ev.phase[phase],
                        icon: phase === activePhase ? <UiIcon name="check" className="size-4" /> : undefined,
                        disabled: phase === activePhase || Boolean(conflict),
                        onClick: () => {
                          writeRows(allRows.map(row => row === env ? { ...row, phase } : row));
                          setActivePhase(phase);
                        },
                      }))}
                    />
                  )}
                  {showSecretToggle && (
                    <button
                      type="button"
                      disabled={!isEditingMode}
                      onClick={() => toggleSecret(index)}
                      title={
                        isSecret
                          ? t.projectSettings.envVars.markedSecret
                          : t.projectSettings.envVars.markSecret
                      }
                      aria-label={
                        isSecret
                          ? t.projectSettings.envVars.markedSecret
                          : t.projectSettings.envVars.markSecret
                      }
                      className={`flex size-8 shrink-0 items-center justify-center rounded-lg border transition-colors ${
                        isSecret
                          ? "border-warning-border bg-warning-bg text-warning"
                          : "border-border/60 bg-muted/30 text-muted-foreground hover:bg-muted/50"
                      } ${!isEditingMode ? "opacity-60 cursor-default" : ""}`}
                    >
                      <UiIcon name="key" className="size-3.5" />
                    </button>
                  )}

                  {showEditControls && isEditingMode && (
                    <button
                      onClick={() => removeEnvVar(index)}
                      disabled={env.removalDisabled}
                      className="flex size-8 shrink-0 items-center justify-center rounded-lg text-muted-foreground/50 hover:text-danger hover:bg-danger-bg transition-colors disabled:opacity-30 disabled:pointer-events-none"
                      type="button"
                      title={env.removalLabel ?? ev.delete}
                    >
                      <UiIcon name="trash" className="size-3.5" />
                    </button>
                  )}
                </div>
                {conflict && <p id={tabId + "-conflict-" + index} className="text-xs text-danger">{conflict}</p>}
              </div>
            );
          })}

          {rowsVisible && (isEditingMode ? (
            <div className={`flex flex-wrap items-center justify-center gap-3 rounded-xl border border-dashed px-4 text-center transition-colors ${isDragging ? "border-primary bg-primary/5" : "border-border bg-muted/20"} ${currentEnvVars.length ? "py-3 sm:justify-between sm:text-start" : "flex-col py-7"}`}>
              {currentEnvVars.length === 0 && (
                <FeatureIllustration name="secrets-credentials" className="illustration-color h-auto w-16" />
              )}
              <div>
                <p className="text-sm font-medium text-foreground">{ev.dropHere}</p>
                <p className="mt-1 text-xs text-muted-foreground">{ev.pasteHint}</p>
              </div>
              <div className="flex flex-wrap justify-center gap-2">{importActions}</div>
            </div>
          ) : currentEnvVars.length === 0 && (
            <div className="py-4 text-center">
              <p className="text-sm font-medium text-foreground">{ev.noneTitle}</p>
              <p className="mt-1 text-xs text-muted-foreground">{ev.emptyHintReadonly}</p>
            </div>
          ))}
        </div>
      )}
    </div>
  );
};

function looksLikeEnvPaste(content: string, allowSingleLine: boolean) {
  const lines = content
    .split(/\r?\n/)
    .filter((line) => line.trim() && !line.trim().startsWith("#"));
  const envLines = lines.filter((line) => {
    const equalIndex = line.indexOf("=");
    if (equalIndex <= 0) return false;
    const key = line.substring(0, equalIndex).trim().replace(/^export\s+/, "");
    return /^[A-Za-z_][A-Za-z0-9_]*$/.test(key);
  });

  if (envLines.length >= 2) {
    return true;
  }

  return allowSingleLine && envLines.length === 1;
}

function getEnvRowIndexFromTarget(target: HTMLElement) {
  const row = target.closest<HTMLElement>("[data-env-index]");
  if (!row?.dataset.envIndex) return undefined;

  const index = Number(row.dataset.envIndex);
  return Number.isInteger(index) ? index : undefined;
}

function detectContainerPort(envVars: EnvironmentVariableRow[]) {
  const portValue = envVars.find((env) => env.phase !== "build" && env.key.trim().toUpperCase() === "PORT")?.value?.trim();
  if (!portValue || !/^\d+$/.test(portValue)) {
    return null;
  }

  const port = Number(portValue);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    return null;
  }

  return String(port);
}

function getEnvResolutionState(
  meta: EnvironmentVariableMeta | undefined,
  value: string,
  t: Dictionary,
) {
  if (!meta) return null;
  const res = t.importProject.environmentVariables.resolution;

  if (isEnvironmentValueMissing(meta, value)) {
    return {
      icon: "warning" as const,
      label: res.needsValue,
      badgeClass: "bg-warning-bg text-warning",
      inputClass: "ring-1 ring-inset ring-warning-border bg-warning-bg focus-visible:ring-warning-border",
    };
  }

  if (meta.source === "default" && value === meta.resolvedValue) {
    return {
      icon: "rotate-left" as const,
      label: res.fallbackDefault,
      badgeClass: "bg-info-bg text-info",
      inputClass: "ring-1 ring-inset ring-info-border bg-info-bg focus-visible:ring-info-border",
    };
  }

  if (meta.source === "env-file" && value === meta.resolvedValue) {
    return {
      icon: "file-text" as const,
      label: res.loadedFromEnv,
      badgeClass: "bg-success-bg text-success",
      inputClass: "ring-1 ring-inset ring-success-border bg-success-bg focus-visible:ring-success-border",
    };
  }

  if (meta.source === "interpolated" && value === meta.resolvedValue) {
    return {
      icon: "rotate-left" as const,
      label: res.interpolated,
      badgeClass: "bg-muted text-muted-foreground",
      inputClass: "",
    };
  }

  return null;
}

function EnvResolutionIcon({ icon: Icon }: { icon: IconName }) {
  return <UiIcon name={Icon} className="size-3" />;
}

export default React.memo(EnvironmentVariables);
