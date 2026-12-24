import { isDeepStrictEqual } from "node:util";
import { workerProjectKey as key } from "@repo/core/cloudflare-worker";
import { createHash } from "node:crypto";
import {
  AppError,
  eventIdentity,
  managedDestination,
  sameManagedDestination,
  isValidCustomHostname,
  isWildcardHostname,
} from "@repo/core";
import type {
  WorkerEventApproval,
  WorkerStorageBinding,
  WorkerPublicationProgress,
  WorkerChange,
} from "@repo/core";
import { changedWorkerEvents } from "./event-change";
import {
  assertNoWorkerSchedules,
  assertWorkerUnchanged,
  consumerPrefix,
  consumerReservation,
  isConsumerTag,
  workerEvents,
} from "./events";
import {
  assertLink,
  checkLinkedEvents,
  checkLinkedUpload,
  readExistingWorker,
  type WorkerLink,
} from "./link";
import { workerStorage } from "./storage";
import type { buildCloudflare, CloudflareBuildOutput } from "../build";
import type { ManagedReleaseRequest, SiteDomainChange } from "../../managed-release";
import {
  publicationJournal,
  type PublicationJournal,
  type ReadWorkerConsumers,
} from "./publication";
import { CloudflareApiError, cloudflareFetch } from "../../../cloudflare-api";
import { workerInvocations } from "./analytics";
import { servingVersion, workerDelivery } from "./delivery";
import type { WorkerAlias, WorkerDomainAccess, WorkerTransport } from "./index";

const digest = (value: string) => createHash("sha256").update(value).digest("hex").slice(0, 32);
const releaseTag = (deploymentId: string) => "openship-rev-" + digest(deploymentId);
const pendingDomain = "openship-pending-domain-";
const domainTag = (alias: WorkerAlias) =>
  "openship-domain-" + digest(JSON.stringify([alias.id, alias.zone_id, alias.hostname]));
// Cloudflare deprecated the environment field. Some responses omit the
// production default. Never treat another explicit environment as ours.
const production = (alias: WorkerAlias) =>
  alias.environment === undefined || alias.environment === "production";
const conflict = (message: string) => new AppError(message, 409, "HOSTING_DOMAIN_CHANGED");

// Storage picks and secret decisions are unordered. Keep event and migration
// order intact, just as we do for the deployed configuration and event marker.
function sameChange(left: WorkerChange, right: WorkerChange) {
  const destination = (cloudflareRelease: WorkerChange["next"]) =>
    managedDestination({ cloudflareRelease })!;
  const actions = (change: WorkerChange) =>
    new Map((change.secretActions ?? []).map((row) => [row.name, row.action]));
  return (
    left.activeId === right.activeId &&
    left.revision === right.revision &&
    left.versionId === right.versionId &&
    left.repair === right.repair &&
    isDeepStrictEqual(actions(left), actions(right)) &&
    (["previous", "next"] as const).every(
      (key) =>
        left[key].entrypoint === right[key].entrypoint &&
        sameManagedDestination(destination(left[key]), destination(right[key])),
    )
  );
}

function workerUpload(
  name: string,
  tags: string[],
  revision: string,
  output: CloudflareBuildOutput,
  runtime: Record<string, string>,
  assets?: string,
  storage: WorkerStorageBinding[] = [],
  events?: ReturnType<typeof workerEvents>,
) {
  const body = new FormData();
  const { mainModule, modules, compatibilityDate, compatibilityFlags, next, vinext } = output;
  if (!mainModule && !assets) throw new AppError("The build produced no Worker or assets.", 400);
  const bindings: {
    type: string;
    name: string;
    text?: string;
    json?: unknown;
    service?: string;
    id?: string;
    namespace_id?: string;
    bucket_name?: string;
  }[] = [];
  for (const part of modules) {
    if (
      !part.name ||
      part.name === "metadata" ||
      body.has(part.name) ||
      /["\r\n\\]/.test(part.name)
    )
      throw new AppError("The build produced an invalid Worker module name.", 400);
    body.append(
      part.name,
      new Blob([Uint8Array.from(part.bytes)], { type: part.contentType }),
      part.name,
    );
  }
  if (mainModule) {
    if (!body.has(mainModule)) throw new AppError("The Worker entry module is missing.", 400);
    const assetName = output.native ? output.native.assets?.binding : "ASSETS";
    if (assets && assetName) bindings.push({ type: "assets", name: assetName });
    for (const [name, value] of Object.entries(output.native?.vars ?? {})) {
      // An explicit runtime secret overrides a same-named config default.
      if (!Object.hasOwn(runtime, name))
        bindings.push(
          typeof value === "string"
            ? { type: "plain_text", name, text: value }
            : { type: "json", name, json: value },
        );
    }
    for (const { kind, binding: name, target } of storage) {
      bindings.push(
        kind === "D1"
          ? { type: "d1", name, id: target }
          : kind === "KV"
            ? { type: "kv_namespace", name, namespace_id: target }
            : { type: "r2_bucket", name, bucket_name: target },
      );
    }
    if (events) bindings.push(...events.bindings);
    if (next) {
      bindings.push({ type: "images", name: "IMAGES" });
      if (!vinext) bindings.push({ type: "service", name: "WORKER_SELF_REFERENCE", service: name });
    }
    for (const [name, text] of Object.entries(runtime)) {
      if (bindings.some((b) => b.name === name))
        throw new AppError(
          `The Worker already uses the binding ${name}. Rename the environment variable.`,
          400,
        );
      bindings.push({ type: "secret_text", name, text });
    }
  }
  const config = {
    run_worker_first: output.native?.assets?.run_worker_first,
    html_handling: output.native?.assets?.html_handling,
    not_found_handling: output.native?.assets?.not_found_handling,
    ...(output.spa && { not_found_handling: "single-page-application" }),
    ...(vinext && {
      html_handling: "none",
      not_found_handling: "none",
      run_worker_first: ["/*", "!/_next/static/*", "!/*/_next/static/*"],
    }),
    _headers: output.headers,
    _redirects: output.redirects,
  };
  body.set(
    "metadata",
    JSON.stringify({
      tags: [...tags, revision],
      annotations: { "workers/tag": revision },
      compatibility_date: compatibilityDate,
      compatibility_flags: compatibilityFlags,
      observability: output.native?.observability,
      ...events?.metadata,
      ...(assets && { assets: { jwt: assets, config } }),
      ...(mainModule && { main_module: mainModule, bindings }),
    }),
  );
  return body;
}

export interface WorkerPublishOptions {
  storage?: WorkerStorageBinding[];
  approval?: WorkerEventApproval;
  checkpoint?: ManagedReleaseRequest["workerJournal"];
  initialDomainCount?: number;
  change?: ManagedReleaseRequest["workerChange"];
}

export function managedWorker(
  api: WorkerTransport,
  access: WorkerDomainAccess,
  readConsumers?: ReadWorkerConsumers,
  linked?: WorkerLink,
) {
  const { account, token, name, script } = api;
  // Legacy duplicates may still be inspected and unlinked, never mutated.
  const writable = (project: string) => access.assertWritable?.(project, name(key(project)));
  const owned = (id: string, tags: string[], alias: WorkerAlias) =>
    alias.service === name(id) && production(alias) && tags.includes(domainTag(alias));

  async function unfinished(project: string, tags: string[] | null) {
    const revisions = tags?.filter((tag) => tag.startsWith("openship-rev-")) ?? [];
    if (!readConsumers || revisions.length !== 1) return;
    const [revision] = revisions;
    const saved = await readConsumers(project, name(key(project)), revision);
    if (saved && releaseTag(saved.deploymentId) === revision) return { ...saved, revision };
  }
  type Unfinished = Awaited<ReturnType<typeof unfinished>>;

  // A confirmed POST can survive a failed tag write or verification. Only
  // carry its receipt across revisions when repairing that same transition.
  function consumerTags(saved: Unfinished, tags: string[], approval?: WorkerEventApproval) {
    const consumers: NonNullable<WorkerPublicationProgress["consumers"]> = {};
    if (!saved?.consumers || !approval?.config.queues?.consumers?.length)
      return { tags, consumers };
    for (const row of approval.config.queues.consumers) {
      const queue = approval.queues.find((queue) => queue.source === row.queue);
      if (!queue) continue;
      const receipt = saved.consumers[queue.id];
      const prefix = consumerPrefix(queue.id);
      if (!receipt?.proof.startsWith(prefix)) continue;
      consumers[queue.id] = receipt;
      tags = [
        ...tags.filter((tag) => !tag.startsWith(prefix) && tag !== consumerReservation(queue.id)),
        receipt.proof,
      ];
    }
    return { tags, consumers };
  }

  async function active(id: string, domain: string) {
    const [subdomain, tags] = await Promise.all([api.subdomain(), api.inspect(id)]);
    if (!tags || domain !== name(id) + "." + subdomain + ".workers.dev")
      throw new AppError(
        "The Worker does not match this project's release.",
        409,
        "HOSTING_RELEASE_MISMATCH",
      );
    return tags;
  }

  async function finish(
    id: string,
    subdomain: string,
    revision: string,
    events: ReturnType<typeof workerEvents>,
    journal: PublicationJournal,
    storage: WorkerStorageBinding[],
    progress?: (message: string) => void,
  ) {
    const resource = name(id);
    if (!journal.stage || journal.stage === "uploading") {
      await journal.advance("configuring");
      progress?.("Confirming Worker version and triggers");
    }
    const versionId = await journal.confirm(() =>
      servingVersion(api, id, revision, journal.versionId),
    );
    await journal.pinVersion(versionId);
    const receipt = {
      url: "https://" + resource + "." + subdomain + ".workers.dev",
      resource,
      revision,
      versionId,
    };

    async function confirmCurrent() {
      await servingVersion(api, id, revision, versionId);
      const tags = await api.inspect(id);
      if (!tags?.includes(revision))
        throw new AppError(
          "The published Worker revision changed.",
          409,
          "HOSTING_RELEASE_MISMATCH",
        );
    }

    const inspectRouting = () =>
      journal.confirm(async () => {
        const routing = await api.routingStatus(id);
        await confirmCurrent();
        return routing;
      });

    async function incomplete(message: string) {
      await journal.advance("incomplete");
      return { ...receipt, setupWarning: "Worker is live, but " + message };
    }

    const configure = journal.stage === "configuring";
    let setup = "trigger";
    try {
      // Storage can change during the upload, even without a restart.
      if (storage.length) {
        setup = "storage";
        progress?.("Rechecking approved Worker storage");
        await workerStorage(account, token).verify(storage);
        setup = "trigger";
      }
      if (configure) {
        await events?.reconcile(
          revision,
          () => journal.confirm(() => servingVersion(api, id, revision, versionId)),
          progress,
        );
      }
      // Both the initial setup and a resumed activation must still have
      // their approved consumers and schedules before reporting success.
      await events?.verify(revision);
    } catch (error) {
      const rejected = error instanceof CloudflareApiError && !error.retryable;
      const conflict =
        error instanceof AppError &&
        (error.code === "WORKER_EVENT_CONFLICT" || error.code === "WORKER_STORAGE_CONFLICT");
      if (!rejected && !conflict) throw error;
      const routing = await inspectRouting();
      if (!routing.serving) throw error;
      const previews = routing.previewsDisabled ? "" : " Check preview URL settings in Cloudflare.";
      return incomplete(setup + " setup is incomplete. " + error.message + previews);
    }
    if (configure) await journal.advance("activating");

    let activationError: unknown;
    if (journal.stage === "activating") {
      // A version annotation identifies the code. Check the script owner too
      // before changing public access, even for Workers without event handlers.
      await journal.confirm(confirmCurrent);
      progress?.("Enabling workers.dev routing");
      try {
        await api.enable(id);
      } catch (error) {
        // diagnostics-ignore: Rethrow below unless the live route confirms activation
        // despite a lost reply.
        activationError = error;
      }
      if (!activationError) await journal.advance("verifying");
    }
    if (!activationError) progress?.("Verifying Worker revision and workers.dev routing");
    const routing = await inspectRouting();
    if (!routing.serving) {
      if (activationError) throw activationError;
      throw new AppError(
        "Check workers.dev routing in Cloudflare.",
        409,
        "WORKER_ROUTING_DISABLED",
      );
    }
    if (!routing.previewsDisabled)
      return incomplete(
        "OpenShip could not confirm preview URLs are disabled. Check preview URL settings in Cloudflare and redeploy.",
      );
    await journal.advance("verified");
    return receipt;
  }

  // A process crash can leave the upload committed but the URL unrecorded.
  // inspect verifies ownership. Only finish the exact revision that was in
  // flight, without checking out another commit or replacing a newer Worker.
  async function recover(
    project: string,
    deploymentId: string,
    approval?: WorkerEventApproval,
    checkpoint?: ManagedReleaseRequest["workerJournal"],
    progress?: (message: string) => void,
    storage: WorkerStorageBinding[] = [],
    change?: ManagedReleaseRequest["workerChange"],
  ) {
    await writable(project);
    const id = key(project);
    const revision = releaseTag(deploymentId);
    const journal = publicationJournal(name(id), revision, checkpoint);
    const [subdomain, tags] = await journal.confirm(() =>
      Promise.all([api.subdomain(), api.inspect(id)]),
    );
    if (!tags?.includes(revision)) {
      if (journal.stage === "uploading") await journal.advance("unconfirmed");
      throw new AppError(
        "Cloudflare could not confirm the interrupted release. Redeploy to try again.",
        409,
        "HOSTING_RELEASE_MISMATCH",
      );
    }
    const events =
      change && eventIdentity(change.previous.events) !== eventIdentity(change.next.events)
        ? changedWorkerEvents(api, id, tags, change, true, editTags, journal)
        : workerEvents(api, id, tags, approval, editTags, journal);
    return finish(id, subdomain, revision, events, journal, storage, progress);
  }

  // A failed verification may leave the new revision serving while the
  // database still points at its predecessor. Only resume the identical
  // approved change, with an account-scoped receipt and live version proof.
  async function resolveChange(
    id: string,
    tags: string[] | null,
    saved: Unfinished,
    change: WorkerPublishOptions["change"],
  ) {
    if (!saved?.failedChange) {
      if (!change || tags?.includes(change.revision)) return change;
    } else if (change && sameChange(saved.failedChange, change)) {
      const versionId = await servingVersion(api, id, saved.revision);
      if (!saved.versionId || saved.versionId === versionId)
        return { ...change, revision: saved.revision, versionId, repair: true };
    }
    throw new AppError(
      "The Worker revision changed. Refresh before redeploying.",
      409,
      "WORKER_CHANGE_CONFLICT",
    );
  }

  async function publish(
    project: string,
    deploymentId: string,
    output: CloudflareBuildOutput,
    runtimeEnv: Record<string, string> = {},
    progress?: (message: string) => void,
    measured?: ManagedReleaseRequest["onPhaseMeasured"],
    options: WorkerPublishOptions = {},
  ) {
    const { storage = [], approval, checkpoint, initialDomainCount = 0 } = options;
    const id = key(project);
    await writable(project);
    const remote = linked && (await readExistingWorker(account, token, linked.name));
    const first = !!remote && !remote.tags.includes(api.ownerTag(id));
    const existing = remote ? (first ? null : remote.tags) : await api.inspect(id);
    const saved = await unfinished(project, existing);
    const change = await resolveChange(id, existing, saved, options.change);
    if (linked && remote) {
      if (first) assertLink(remote.review, linked);
      else {
        // A first link starts with no schedules. If its upload succeeded
        // before cron setup failed, the empty schedule is still expected.
        const previous = change?.repair ? change.previous : !change && saved ? {} : undefined;
        checkLinkedEvents(
          remote.review,
          change && !change.repair ? change.previous.events : approval,
          previous,
        );
        const revisions = remote.tags.filter((tag) => tag.startsWith("openship-rev-"));
        if (revisions.length !== 1)
          throw conflict("Cannot confirm the linked Worker's previous deployment.");
        await servingVersion(api, id, revisions[0]);
      }
    }
    const inherited = (change ? change.next.linkedWorker : linked)?.secrets ?? [];
    for (const secret of output.cliRequirements?.secrets ?? []) {
      if (!Object.hasOwn(runtimeEnv, secret) && !inherited.includes(secret))
        throw new AppError("Set the Worker runtime secret " + secret + " before deployment.", 400);
    }
    const subdomain = await api.subdomain();
    const revision = releaseTag(deploymentId);
    const journal = publicationJournal(name(id), revision, checkpoint);
    const prior =
      existing &&
      consumerTags(saved, existing, change && !change.repair ? change.previous.events : approval);
    const ownership = prior?.tags ?? null;
    const events =
      change && eventIdentity(change.previous.events) !== eventIdentity(change.next.events)
        ? changedWorkerEvents(api, id, ownership!, change, false, editTags, journal)
        : workerEvents(api, id, ownership, approval, editTags, journal);
    if (events) {
      if (!output.native || !output.mainModule)
        throw new AppError("Events require a native Worker.", 400);
      const names = new Set([
        ...Object.keys(runtimeEnv),
        ...Object.keys(output.native.vars),
        output.native.assets?.binding,
        ...storage.map((row) => row.binding),
      ]);
      if (events.bindings.some((row) => names.has(row.name)))
        throw new AppError("A Worker event binding conflicts with another binding.", 400);
      progress?.("Checking queues and scheduled triggers");
      await events.preflight();
    }
    if (!existing?.includes(revision)) {
      if (storage.length) {
        if (!output.native || !output.mainModule)
          throw new AppError("Storage bindings require a native Worker.", 400);
        for (const { binding } of storage) {
          if (
            Object.hasOwn(runtimeEnv, binding) ||
            Object.hasOwn(output.native.vars, binding) ||
            output.native.assets?.binding === binding
          )
            throw new AppError(
              "A Worker storage binding conflicts with a variable or asset binding.",
              400,
            );
        }
        progress?.("Checking approved Cloudflare storage bindings");
        await workerStorage(account, token).verify(storage);
      }
      let assets: string | undefined;
      if (output.assets.length) {
        const started = performance.now();
        progress?.(`Syncing ${output.assets.length} assets to Cloudflare`);
        assets = await api.uploadAssets(id, output.assets);
        measured?.("artifactUpload", Math.round(performance.now() - started));
      }
      const started = performance.now();
      if (!remote && (assets || events)) {
        const current = await api.inspect(id);
        if (JSON.stringify(current?.sort()) !== JSON.stringify(existing?.sort()))
          throw new AppError(
            "The Worker changed during publication. Try again.",
            409,
            "HOSTING_RELEASE_MISMATCH",
          );
      }
      // Let Cloudflare evaluate the final tag count before first activation.
      // Only the immutable domain ID proves ownership. Drop unused slots on redeploy.
      const tags = (ownership ?? [...(remote?.tags ?? []), api.ownerTag(id)]).filter(
        (tag) =>
          !tag.startsWith("openship-rev-") &&
          !tag.startsWith(pendingDomain) &&
          !(change && tag.startsWith("openship-events-")),
      );
      if (!existing) {
        for (let i = 0; i < initialDomainCount; i++) tags.push(pendingDomain + i);
      }
      if (events) {
        if (!tags.includes(events.marker)) tags.push(events.marker);
        tags.push(...events.reservations);
      }
      const body = workerUpload(
        name(id),
        tags,
        revision,
        output,
        runtimeEnv,
        assets,
        storage,
        events,
      );
      if (remote && linked) {
        checkLinkedUpload(body, remote.review, first, inherited, change?.secretActions);
        const latest = await readExistingWorker(account, token, linked.name);
        if (latest.review.fingerprint !== remote.review.fingerprint)
          throw conflict("The linked Worker changed during publication. Review it again.");
      }
      if (change) await servingVersion(api, id, change.revision, change.versionId);
      await journal.advance("uploading", change?.repair ? prior?.consumers : undefined);
      progress?.("Publishing the Worker and its assets");
      try {
        await api.upload(id, body);
      } catch (error) {
        if (error instanceof CloudflareApiError && !error.retryable) {
          // Only a direct client-error response to this PUT disproves an upload.
          if (error.providerStatus >= 400 && error.providerStatus < 500)
            await journal.advance("rejected");
          throw error;
        }
        // Inspect an ambiguous PUT without replaying it. If the read also
        // fails, keep the execution open for the recovery sweep.
        let current;
        try {
          current = await journal.confirm(() => api.inspect(id));
        } catch (inspection) {
          if (inspection instanceof CloudflareApiError && inspection.retryable)
            throw new AppError(
              "Worker upload confirmation is pending.",
              503,
              "MANAGED_RELEASE_PENDING",
            );
          throw inspection;
        }
        if (!current?.includes(revision)) {
          // A missing or stale settings read cannot disprove an ambiguous PUT.
          // A later retry still needs the live revision and serving version.
          await journal.advance("unconfirmed");
          throw error;
        }
      }
      measured?.("edgePublish", Math.round(performance.now() - started));
    }
    return finish(id, subdomain, revision, events, journal, storage, progress);
  }

  async function routing(id: string, domain: string) {
    const tags = await active(id, domain);
    const routes = await api.listDomains(id);
    const ours = routes.filter((route) => owned(id, tags, route));
    const aliases = ours
      .filter((route) => route.enabled !== false)
      .map((route) => route.hostname)
      .sort();
    return {
      domain,
      aliases,
      pending: false,
      zones: Object.fromEntries(ours.map((route) => [route.hostname, route.zone_id])),
      revision: digest(JSON.stringify([tags.slice().sort(), aliases])),
      consoleUrl:
        "https://dash.cloudflare.com/" +
        account +
        "/workers/services/view/" +
        name(id) +
        "/production/settings/domains",
    };
  }

  // A route added independently in Cloudflare can use the same hostname. Track the
  // immutable domain ID in the Worker tags so removing a project preserves that route.
  async function editTags(id: string, tags: string[]) {
    await cloudflareFetch(token, script(id) + "/script-settings", {
      method: "PATCH",
      body: JSON.stringify({ tags }),
    });
  }
  async function attach(id: string, domain: string, hostname: string) {
    if (!isValidCustomHostname(hostname) || isWildcardHostname(hostname))
      throw conflict("Choose a single public hostname for this Worker.");
    await access.lock(hostname).run(async () => {
      const zoneId = await access.zoneId(hostname);
      const tags = await active(id, domain);
      const matches = await api.domainsForHost(hostname);
      if (matches.length === 1 && owned(id, tags, matches[0])) return;
      if (matches.length) throw conflict("This hostname is already assigned to a Worker.");
      await access.checkRecords(zoneId, hostname);
      const result = await api.attach(id, hostname, zoneId);
      if (
        !result?.id ||
        result.hostname !== hostname ||
        result.service !== name(id) ||
        result.zone_id !== zoneId ||
        !production(result)
      )
        throw conflict("Cloudflare could not confirm the Worker's custom domain.");
      const marker = domainTag(result);
      try {
        const slot = tags.findIndex((tag) => tag.startsWith(pendingDomain));
        await editTags(id, [...tags.filter((_, index) => index !== slot), marker]);
      } catch (error) {
        // The tag PATCH may have succeeded despite a lost response. Otherwise
        // undo only our freshly created route, identified by its immutable ID.
        const [current, aliases] = await Promise.all([
          api.inspect(id),
          api.domainsForHost(hostname),
        ]);
        const alias = aliases.find((candidate) => candidate.id === result.id);
        if (
          current &&
          alias &&
          production(alias) &&
          alias.service === name(id) &&
          domainTag(alias) === marker
        ) {
          if (current.includes(marker)) return;
          await api.detach(result.id);
        }
        throw error;
      }
    });
  }
  async function domains(project: string, domain: string, change?: SiteDomainChange) {
    const id = key(project);
    const state = await routing(id, domain);
    if (!change) return state;
    await writable(project);
    if (state.revision !== change.revision)
      throw conflict("The Worker changed. Refresh and try again.");
    const apply = async () => {
      for (const hostname of new Set(change.hostnames)) {
        if (state.aliases.includes(hostname)) continue;
        change.validation?.signal.throwIfAborted();
        await attach(id, domain, hostname);
      }
      return routing(id, domain);
    };
    return change.withMutation ? change.withMutation(apply) : apply();
  }

  async function detach(project: string, domain: string, alias: string) {
    const id = key(project);
    await writable(project);
    await access.lock(alias).run(async () => {
      const tags = await active(id, domain);
      const matches = await api.domainsForHost(alias);
      if (!matches.length) return;
      if (matches.length !== 1 || !owned(id, tags, matches[0]))
        throw conflict("This project's Worker does not own that custom domain.");
      await api.detach(matches[0].id);
      await editTags(
        id,
        tags.filter((tag) => tag !== domainTag(matches[0])),
      );
    });
  }

  async function removalPlan(project: string, approval?: WorkerEventApproval) {
    if (linked) return;
    await writable(project);
    const id = key(project);
    const tags = await api.inspect(id);
    if (!tags) return;
    const aliases = await api.listDomains(id);
    if (aliases.some((route) => !owned(id, tags, route)))
      throw conflict(
        "Detach the independently configured custom domains in Cloudflare before retrying removal.",
      );
    const consumers = approval?.config.queues?.consumers ?? [];
    const queues =
      approval?.queues.filter((queue) => consumers.some((row) => row.queue === queue.source)) ?? [];
    if (
      tags.some(
        (tag) =>
          isConsumerTag(tag) &&
          !queues.some(
            (queue) =>
              tag.startsWith(consumerPrefix(queue.id)) || tag === consumerReservation(queue.id),
          ),
      )
    )
      throw conflict("Redeploy to finish retiring queue consumers before removing this Worker.");
    const { tags: ownership } = consumerTags(await unfinished(project, tags), tags, approval);
    const events = workerEvents(api, id, ownership, approval);
    if (!events) await assertNoWorkerSchedules(token, script(id));
    return { id, tags, aliases, events };
  }

  async function checkRemoval(project: string, approval?: WorkerEventApproval) {
    const plan = await removalPlan(project, approval);
    await plan?.events?.checkRemoval();
  }

  async function remove(project: string, approval?: WorkerEventApproval) {
    const plan = await removalPlan(project, approval);
    if (!plan) return;
    const { id, tags, aliases, events } = plan;
    await events?.detach(tags);
    try {
      for (const alias of aliases) {
        await access.lock(alias.hostname).run(async () => {
          const current = await api.domainsForHost(alias.hostname);
          if (!current.length) return;
          if (current.length !== 1 || !owned(id, tags, current[0]) || current[0].id !== alias.id)
            throw conflict("The Worker domain changed during cleanup.");
          await assertWorkerUnchanged(api, id, tags);
          await api.detach(alias.id);
        });
      }
      if ((await api.listDomains(id)).length)
        throw conflict("Cloudflare is still detaching custom domains.");
      const current = await api.inspect(id);
      if (!current) return;
      if (current.length !== tags.length || !tags.every((tag) => current.includes(tag)))
        throw conflict("The Worker changed during cleanup.");
      // Recheck after domain/consumer cleanup. Only a cron-only Worker
      // may still have its explicitly approved schedules at deletion.
      if (approval?.config.triggers?.crons.length && !approval.config.queues?.consumers?.length)
        await events?.checkRemoval();
      else await assertNoWorkerSchedules(token, script(id));
      await cloudflareFetch(token, script(id), { method: "DELETE" });
    } catch (error) {
      if (!approval?.config.queues?.consumers?.length) throw error;
      const detail = error instanceof Error ? error.message : "Cloudflare did not confirm removal.";
      throw new AppError(
        "Queue consumers were detached, but the Worker may still serve requests. " +
          "Retry project removal. " +
          detail,
        409,
        "WORKER_CLEANUP_INCOMPLETE",
      );
    }
  }

  return {
    publish: linked
      ? (...args: Parameters<typeof publish>) =>
          access.lock("script:" + linked.name).run(() => publish(...args))
      : publish,
    recover,
    domains,
    detach,
    checkRemoval,
    remove,
    delivery: workerDelivery(api, key, active, routing, writable),
    async traffic(project: string, domain: string, from: number, to: number) {
      const id = key(project);
      await active(id, domain);
      return workerInvocations(token, account, name(id), from, to);
    },
  };
}

/** The builder receives only build inputs. The caller retains the publication
 * fence and can replay a lost receipt without starting a second build. */
export function cloudflareManagedReleases(
  worker: Pick<ReturnType<typeof managedWorker>, "recover" | "publish">,
  build: typeof buildCloudflare,
) {
  return async (request: ManagedReleaseRequest) => {
    if (request.buildCompleted) {
      request.progress("Checking the published Worker revision");
      const { projectId, deploymentId, instructions } = request;
      await request.publish(() =>
        worker.recover(
          projectId,
          deploymentId,
          instructions.events,
          request.workerJournal,
          request.progress,
          instructions.storage,
          ...(request.workerChange ? [request.workerChange] : []),
        ),
      );
      return;
    }
    const start = new Date().toISOString();
    const started = performance.now();
    await request.onBuildTiming?.("", start, null);
    // Explicit allow-list. Build scripts never receive runtime secrets or provider access.
    const { projectId, deploymentId, checkout, buildEnv, signal, progress, instructions, port, onPhaseMeasured } = request;
    const output = await build({
      projectId, deploymentId, checkout, buildEnv, signal, progress, instructions, port, onPhaseMeasured,
    });
    await request.onBuildTiming?.("", start, Math.round(performance.now() - started));
    signal.throwIfAborted();
    await request.publish(async () => {
      signal.throwIfAborted();
      return worker.publish(
        projectId,
        deploymentId,
        output,
        request.runtimeEnv,
        progress,
        onPhaseMeasured,
        {
          storage: instructions.storage,
          approval: instructions.events,
          checkpoint: request.workerJournal,
          change: request.workerChange,
          initialDomainCount: request.workerDomainCount,
        },
      );
    });
  };
}
