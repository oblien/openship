/**
 * `openship backup` — policies, runs, restores, and destinations.
 *
 * Grounded in apps/api/src/modules/backups/backup.routes.ts and
 * apps/api/src/modules/backup-destinations/destination.routes.ts.
 * Every subcommand cites the route it hits above its action.
 */
import { Command } from "commander";
import ora from "ora";
import { readFileSync } from "node:fs";
import { getShipClient, ApiError } from "../lib/ship-client";
import { exitCommand, rethrowCommandExit } from "../lib/command-exit";
import type { CreateBackupDestinationInput, UpdateBackupDestinationInput, PreflightBackupDestinationInput, UpdateBackupPolicyInput, PrepareBackupRestoreInput } from "@repo/sdk";
import { err, info, isJsonMode, ok, printJson, printJsonLine, printTable } from "../lib/output";
import { positiveInteger } from "../lib/command-input";
import { printResult } from "../lib/cmd-helpers";

type Row = Record<string, unknown>;

async function guard(fn: () => Promise<void>): Promise<void> {
  try {
    await fn();
  } catch (e) {
    rethrowCommandExit(e);
    const msg = e instanceof ApiError ? e.message : e instanceof Error ? e.message : String(e);
    err(`\n  ${msg}\n`);
    exitCommand(1);
  }
}

/** Print an envelope's `data` as a table (or raw JSON in --json mode). */
function show(data: unknown, columns?: string[]): void {
  if (isJsonMode()) {
    printJson(data);
    return;
  }
  const rows = Array.isArray(data) ? (data as Row[]) : [data as Row];
  printTable(rows.map((r) => pick(r, columns)), columns);
}

/** Narrow an object to the given keys (present ones only) for compact tables. */
function pick(row: Row, keys?: string[]): Row {
  if (!keys) return row;
  const out: Row = {};
  for (const k of keys) if (k in row) out[k] = row[k];
  return out;
}

function retentionValue(value: string | undefined, label: string): number | undefined {
  if (value === undefined) return undefined;
  const n = Number(value);
  if (!/^\d+$/.test(value) || !Number.isSafeInteger(n)) {
    throw new Error(`${label} must be a non-negative integer`);
  }
  return n;
}

function toInt(v: string | undefined, label: string): number | undefined {
  if (v === undefined) return undefined;
  const n = Number(v);
  if (!/^\d+$/.test(v) || !Number.isSafeInteger(n)) throw new Error(`${label} must be an integer`);
  return n;
}

function fmtBytes(n: number | null | undefined): string {
  if (!n || n < 0) return "";
  const units = ["B", "KB", "MB", "GB", "TB"];
  let v = n;
  let i = 0;
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024;
    i++;
  }
  return `${v.toFixed(i === 0 ? 0 : 1)}${units[i]}`;
}

/**
 * Follow snapshots through completion or preparation. Also accept servers
 * that send individual transitions and progress events.
 */
async function followStream(id: string, kind: "backup" | "restore" | "batch", untilPrepared = false): Promise<string> {
  const label = kind === "batch" ? `backup ${id}` : kind;
  const spinner = isJsonMode() ? null : ora(`${label}: connecting…`).start();
  let status = "unknown";
  try {
    const operations = getShipClient().backups;
    const events = kind === "restore" ? operations.streamRestore(id) : operations.streamRun(id);
    for await (const ev of events) {
      let payload: Record<string, unknown>;
      try {
        payload = JSON.parse(ev.data) as Record<string, unknown>;
      } catch {
        continue;
      }
      if (isJsonMode()) {
        if (kind === "batch") printJsonLine({ ...payload, runId: id });
        else printJson(payload);
      }

      const type = (payload.type as string) ?? ev.event;
      const row = type === "snapshot" ? (payload.run ?? payload.restore) as Row | undefined : payload;
      if (type === "snapshot") {
        status = (row?.status as string) ?? status;
        if (spinner) spinner.text = `${label}: ${status}`;
      } else if (type === "transition") {
        status = (payload.status as string) ?? status;
        const bytes = (payload.bytesTransferred ?? payload.bytesRestored) as number | undefined;
        if (spinner) spinner.text = `${label}: ${status}${bytes ? ` (${fmtBytes(bytes)})` : ""}`;
      } else if (type === "progress") {
        const artifact = (payload.currentArtifact as string) ?? "working";
        const bytes = payload.bytesTransferred as number | undefined;
        if (spinner) spinner.text = `${label}: ${artifact} ${fmtBytes(bytes)}`.trimEnd();
      } else if (type === "complete") {
        status = (payload.status as string) ?? status;
        const errMsg = payload.errorMessage as string | undefined;
        if (status === "succeeded") spinner?.succeed(`${label} succeeded`);
        else spinner?.fail(`${label} ${status}${errMsg ? `: ${errMsg}` : ""}`);
        break;
      }
      if (untilPrepared && status === "prepared") {
        // A late subscriber can miss the warning. The prepared row records
        // the weakest check performed across all artifacts.
        const integrity = (row?.meta as Row | undefined)?.integrity;
        const ready = "Restore prepared; waiting for apply confirmation";
        if (integrity === "size-only") {
          spinner?.warn(`${ready}. At least one artifact was checked by size only.`);
        } else if (integrity === "deferred") {
          spinner?.warn(`${ready}. Checksum verification was deferred by the backup policy.`);
        } else {
          spinner?.succeed(integrity === "sha256" ? `${ready}. SHA-256 verified.` : ready);
        }
        break;
      }
    }
  } catch (e) {
    spinner?.stop();
    throw e;
  }
  spinner?.stop();
  return status;
}

// ─── policy ────────────────────────────────────────────────────────────────

const policyCmd = new Command("policy").description("Backup policies (schedules) for a project");

policyCmd
  .command("list")
  .description("List backup policies for a project")
  // GET /api/projects/:projectId/backup-policies
  .requiredOption("--project <id>", "Project ID")
  .action((opts) =>
    guard(async () => {
      const data = await getShipClient().backups.listPolicies(opts.project);
      show(data, [
        "id",
        "enabled",
        "cronExpression",
        "triggerOnPreDeploy",
        "serviceId",
        "destinationId",
        "payloadKind",
      ]);
    }),
  );

policyCmd
  .command("create")
  .description("Create a backup policy for a project")
  // POST /api/projects/:projectId/backup-policies
  .requiredOption("--project <id>", "Project ID")
  .requiredOption("--destination <id>", "Backup destination ID")
  .option("--service <id>", "Scope the policy to a single service")
  .option("--cron <expr>", "Cron schedule (e.g. '0 3 * * *')")
  .option("--pre-deploy", "Also run this backup before each deploy")
  .option("--retain-count <n>", "Keep at most N runs")
  .option("--retain-days <n>", "Keep runs for N days")
  .option("--payload-kind <kind>", "Payload kind (default: auto)")
  .option("--payload-config <json>", "Payload config as a JSON object")
  .option("--pre-hook <cmd>", "Shell command run before the backup")
  .option("--post-hook <cmd>", "Shell command run after the backup")
  .option("--encrypt", "Encrypt backups before upload. Save run metadata, including the original organizationId and object keys, off the server. OpenShip Cloud manages the secret for Cloud backups. Self-hosted operators must keep the original BETTER_AUTH_SECRET separately and never share it.")
  .option("--disabled", "Create the policy disabled")
  .action((opts) =>
    guard(async () => {
      let payloadConfig: Record<string, unknown> | undefined;
      if (opts.payloadConfig) {
        try {
          payloadConfig = JSON.parse(opts.payloadConfig);
        } catch {
          throw new Error("--payload-config must be valid JSON");
        }
      }
      const body = {
        destinationId: opts.destination,
        serviceId: opts.service ?? null,
        cronExpression: opts.cron,
        triggerOnPreDeploy: opts.preDeploy || undefined,
        retainCount: retentionValue(opts.retainCount, "--retain-count"),
        retainDays: retentionValue(opts.retainDays, "--retain-days"),
        payloadKind: opts.payloadKind,
        payloadConfig,
        preHook: opts.preHook,
        postHook: opts.postHook,
        encryptionAtRest: opts.encrypt,
        enabled: opts.disabled ? false : undefined,
      };
      const data = await getShipClient().backups.createPolicy(opts.project, body);
      ok(`\n  Policy created: ${data.id}\n`);
      show(data, ["id", "enabled", "cronExpression", "triggerOnPreDeploy", "destinationId"]);
    }),
  );

policyCmd
  .command("run")
  .description("Trigger a policy's backup now")
  // POST /api/backup-policies/:policyId/run
  .argument("<policyId>", "Backup policy ID")
  .option("--follow", "Stream the run to completion")
  .action((policyId, opts) =>
    guard(async () => {
      const data = await getShipClient().backups.run(policyId);
      const ids = [...new Set([data.runId, ...(data.runIds ?? [])])];
      if (opts.follow && ids.length > 1) {
        ok(`\n  Backup started: runs ${ids.join(", ")}\n`);
        // Each stream starts with a durable snapshot, including runs that
        // finished while we followed a sibling. Keep one connection open at a time.
        const failures: string[] = [];
        for (const id of ids) {
          try {
            const status = await followStream(id, "batch");
            if (status !== "succeeded") failures.push(`${id} (${status})`);
          } catch (error) {
            rethrowCommandExit(error);
            failures.push(`${id} (stream error)`);
            err(`Could not follow backup ${id}: ${error instanceof Error ? error.message : String(error)}`, error);
          }
        }
        if (failures.length) {
          err(`Backup runs without confirmed success: ${failures.join(", ")}`);
          exitCommand(1);
        }
        return;
      }
      ok(`\n  Backup started: run ${data.runId}\n`);
      if (opts.follow) {
        const status = await followStream(data.runId, "backup");
        if (status !== "succeeded") exitCommand(1);
      } else if (isJsonMode()) {
        printJson(data);
      } else {
        info(`  Follow it with:  openship backup run get ${data.runId} --follow\n`);
      }
    }),
  );

policyCmd.command("update").description("Update a backup policy from a JSON file")
  .argument("<policyId>").argument("<file>").action((policyId, file) => guard(async () => {
    const input = JSON.parse(readFileSync(file, "utf8")) as UpdateBackupPolicyInput;
    show(await getShipClient().backups.updatePolicy(policyId, input));
  }));
policyCmd.command("remove").alias("rm").description("Remove a backup policy")
  .argument("<policyId>").action(policyId => guard(async () => {
    const output = await getShipClient().backups.removePolicy(policyId);
    if (isJsonMode()) printJson(output); else ok(`\n  Backup policy removed: ${policyId}\n`);
  }));

// ─── run ─────────────────────────────────────────────────────────────────────

const runCmd = new Command("run").description("Backup runs (executions)");

runCmd
  .command("list")
  .description("List backup runs for a project")
  // GET /api/projects/:projectId/backup-runs?serviceId=&limit=
  .requiredOption("--project <id>", "Project ID")
  .option("--service <id>", "Filter to a single service")
  .option("--limit <n>", "Max rows (default 50)")
  .action((opts) =>
    guard(async () => {
      const data = await getShipClient().backups.listRuns(opts.project, { serviceId: opts.service, limit: toInt(opts.limit, "--limit") });
      show(data, [
        "id",
        "status",
        "sourceKind",
        "serviceId",
        "triggeredBy",
        "bytesTransferred",
        "startedAt",
        "finishedAt",
      ]);
    }),
  );

runCmd
  .command("get")
  .description("Show one run (optionally stream it)")
  // GET /api/backup-runs/:runId  (+ /stream for --follow)
  .argument("<runId>", "Backup run ID")
  .option("--follow", "Stream progress to completion")
  .action((runId, opts) =>
    guard(async () => {
      if (opts.follow) {
        const status = await followStream(runId, "backup");
        if (status !== "succeeded") exitCommand(1);
        return;
      }
      const data = await getShipClient().backups.getRun(runId);
      show(data);
    }),
  );

runCmd
  .command("protect")
  .description("Protect a run from retention pruning (or release it)")
  // POST /api/backup-runs/:runId/protect  { until?, protected? }
  .argument("<runId>", "Backup run ID")
  .option("--until <iso>", "Protect until this ISO timestamp")
  .option("--release", "Clear the protection so retention can prune it")
  .action((runId, opts) =>
    guard(async () => {
      const body = opts.release
        ? { protected: false }
        : opts.until
          ? { until: opts.until }
          : { protected: true };
      const data = await getShipClient().backups.protectRun(runId, body);
      if (isJsonMode()) printJson(data);
      else if (data.retentionLockedUntil) ok(`\n  Protected until ${data.retentionLockedUntil}\n`);
      else ok(`\n  Protection cleared\n`);
    }),
  );

runCmd
  .command("restore")
  .description("Prepare a restore from a run (stages it; apply separately)")
  // POST /api/backup-runs/:runId/restore/prepare → { restoreId, confirmationToken }
  .argument("<runId>", "Backup run ID to restore from")
  .option("--mode <mode>", "in_place (default) or to_fork", "in_place")
  .option("--fork-server <id>", "Target mail server ID (required for --mode to_fork)")
  .option("--follow", "Stream the preparation phase")
  .action((runId, opts) =>
    guard(async () => {
      if (opts.mode !== "in_place" && opts.mode !== "to_fork") {
        throw new Error("--mode must be 'in_place' or 'to_fork'");
      }
      const body: PrepareBackupRestoreInput = { mode: opts.mode };
      if (opts.mode === "to_fork") body.forkMailServerId = opts.forkServer ?? null;
      const data = await getShipClient().backups.prepareRestore(runId, body);
      if (isJsonMode()) printJson(data);
      else {
        ok(`\n  Restore preparation started: ${data.restoreId}\n`);
        info(`  Confirmation token: ${data.confirmationToken}`);
        info(
          `  Apply it with:  openship backup restore apply ${data.restoreId} --token ${data.confirmationToken}\n`,
        );
      }
      if (opts.follow) {
        const status = await followStream(data.restoreId, "restore", true);
        if (status !== "prepared" && status !== "succeeded") exitCommand(1);
      }
    }),
  );

// ─── restore ───────────────────────────────────────────────────────────────

const restoreCmd = new Command("restore").description("Manage staged restores");

restoreCmd
  .command("apply")
  .description("Apply a staged restore (destructive)")
  // POST /api/backup-restores/:restoreId/apply  { confirmationToken }
  .argument("<restoreId>", "Restore ID from `backup run restore`")
  .requiredOption("--token <token>", "Confirmation token from prepare")
  .option("--follow", "Stream the restore to completion")
  .action((restoreId, opts) =>
    guard(async () => {
      const data = await getShipClient().backups.applyRestore(restoreId, { confirmationToken: opts.token });
      ok(`\n  Restore applying: ${restoreId}\n`);
      if (opts.follow) {
        const status = await followStream(restoreId, "restore");
        if (status !== "succeeded") exitCommand(1);
      } else if (isJsonMode()) printJson(data);
    }),
  );

restoreCmd
  .command("cancel")
  .description("Cancel a staged or in-flight restore")
  // POST /api/backup-restores/:restoreId/cancel
  .argument("<restoreId>", "Restore ID")
  .action((restoreId) =>
    guard(async () => {
      const data = await getShipClient().backups.cancelRestore(restoreId);
      if (isJsonMode()) { printJson(data); return; }
      // A cancel during `applying` is a request the running phase honors at its
      // next checkpoint — printing "cancelled" there would be a lie, and the
      // partial-data warning is the whole reason the operator needs the
      // distinction.
      if (data.status === "cancelled") {
        ok(`\n  Restore cancelled: ${restoreId}${data.forced ? " (forced)" : ""}\n`);
      } else if (data.accepted) {
        info(
          `\n  Cancellation requested: ${restoreId} (status=${data.status}).\n` +
            `  Follow it with: openship backup restore get ${restoreId} --follow\n`,
        );
      } else {
        info(`\n  Restore ${restoreId} already finished (status=${data.status}) — nothing to cancel.\n`);
      }
      if (data.destructive) {
        err(
          `  The restore had already begun writing its target, so that target now holds\n` +
            `  PARTIAL data. Re-run this restore (or a newer one) to completion before\n` +
            `  starting the service.\n`,
        );
      }
    }),
  );

restoreCmd
  .command("get")
  .description("Show one restore (optionally stream it)")
  // GET /api/backup-restores/:restoreId  (+ /stream for --follow)
  .argument("<restoreId>", "Restore ID")
  .option("--follow", "Stream progress to completion")
  .action((restoreId, opts) =>
    guard(async () => {
      if (opts.follow) {
        const status = await followStream(restoreId, "restore");
        if (status !== "succeeded") exitCommand(1);
        return;
      }
      const data = await getShipClient().backups.getRestore(restoreId);
      show(data);
    }),
  );

// ─── destination ─────────────────────────────────────────────────────────────

const destinationCmd = new Command("destination").description("Backup destinations (storage targets)");
destinationCmd.command("history").description("Read backup history across destinations with a continuation cursor")
  .option("--limit <number>", "Maximum results", positiveInteger).option("--before <cursor>", "Continuation cursor")
  .action(opts => printResult(() => getShipClient().backupDestinations.history({ limit: opts.limit, before: opts.before })));
destinationCmd.command("runs").argument("<id>", "Destination ID").description("Read a destination's backup runs and next cursor")
  .option("--limit <number>", "Maximum results", positiveInteger).option("--before <cursor>", "Continuation cursor")
  .action((id: string, opts) => printResult(() => getShipClient().backupDestinations.runs(id, { limit: opts.limit, before: opts.before })));

destinationCmd
  .command("list")
  .description("List backup destinations")
  // GET /api/backup-destinations
  .action(() =>
    guard(async () => {
      const data = await getShipClient().backupDestinations.list();
      show(data, [
        "id",
        "name",
        "kind",
        "bucket",
        "endpoint",
        "isDefault",
        "lastVerifiedAt",
        "lastVerifyError",
      ]);
    }),
  );

destinationCmd
  .command("create")
  .description("Create a backup destination")
  // POST /api/backup-destinations
  .requiredOption("--name <name>", "Display name")
  .requiredOption("--kind <kind>", "s3_compatible | sftp | openship_server | local")
  .option("--endpoint <url>", "Endpoint URL / absolute path (local)")
  .option("--region <region>", "S3 region")
  .option("--bucket <bucket>", "S3 bucket")
  .option("--path-prefix <prefix>", "Key/path prefix")
  .option("--ssh-host <host>", "SFTP host")
  .option("--ssh-port <port>", "SFTP port")
  .option("--ssh-user <user>", "SFTP user")
  .option("--server <id>", "Server ID (openship_server kind)")
  .option("--access-key-id <id>", "S3 access key ID")
  .option("--secret-access-key <key>", "S3 secret access key")
  .option("--sftp-password <pw>", "SFTP password")
  .option("--sftp-private-key <key>", "SFTP private key (raw)")
  .option("--sftp-private-key-file <path>", "Read the SFTP private key from a file")
  .option("--sftp-key-passphrase <pw>", "SFTP private key passphrase")
  .option("--default", "Mark as the default destination")
  .action((opts) =>
    guard(async () => {
      let sftpPrivateKey: string | undefined = opts.sftpPrivateKey;
      if (opts.sftpPrivateKeyFile) {
        try {
          sftpPrivateKey = readFileSync(opts.sftpPrivateKeyFile, "utf8");
        } catch {
          throw new Error(`Cannot read key file: ${opts.sftpPrivateKeyFile}`);
        }
      }
      const body: CreateBackupDestinationInput = {
        name: opts.name,
        kind: opts.kind,
        endpoint: opts.endpoint,
        region: opts.region,
        bucket: opts.bucket,
        pathPrefix: opts.pathPrefix,
        sshHost: opts.sshHost,
        sshPort: toInt(opts.sshPort, "--ssh-port"),
        sshUser: opts.sshUser,
        serverId: opts.server,
        accessKeyId: opts.accessKeyId,
        secretAccessKey: opts.secretAccessKey,
        sftpPassword: opts.sftpPassword,
        sftpPrivateKey,
        sftpKeyPassphrase: opts.sftpKeyPassphrase,
        isDefault: opts.default || undefined,
      };
      const data = await getShipClient().backupDestinations.create(body);
      ok(`\n  Destination created: ${data.id}\n`);
      show(data, ["id", "name", "kind", "bucket", "endpoint", "isDefault"]);
    }),
  );

destinationCmd
  .command("preflight")
  .description("Verify a destination (write + read + delete a probe object)")
  // POST /api/backup-destinations/:id/preflight → { ok, reason? }
  .argument("<destinationId>", "Destination ID")
  .action((destinationId) =>
    guard(async () => {
      const spinner = isJsonMode() ? null : ora("Running preflight…").start();
      try {
        const data = await getShipClient().backupDestinations.preflight(destinationId);
        if (isJsonMode()) printJson(data);
        else if (data.ok) spinner?.succeed("Destination reachable");
        else spinner?.fail(`Preflight failed: ${data.reason ?? "unknown"}`);
        if (!data.ok) exitCommand(1);
      } finally { spinner?.stop(); }
    }),
  );

destinationCmd.command("get").argument("<id>", "Destination ID")
  .description("Show a destination without revealing its credentials")
  .action((id: string) => guard(async () => { show(await getShipClient().backupDestinations.get(id)); }));
destinationCmd.command("usage").argument("<id>", "Destination ID")
  .description("Show policies and stored backup usage for a destination")
  .action((id: string) => guard(async () => { printJson(await getShipClient().backupDestinations.usage(id)); }));
destinationCmd.command("update").argument("<id>", "Destination ID").argument("<file>", "JSON destination patch")
  .description("Update selected destination fields; omitted credentials stay unchanged")
  .action((id: string, file: string) => guard(async () => {
    const input = JSON.parse(readFileSync(file, "utf8")) as UpdateBackupDestinationInput;
    show(await getShipClient().backupDestinations.update(id, input));
  }));
destinationCmd.command("remove").alias("rm").argument("<id>", "Destination ID")
  .description("Remove a destination that has no active policies")
  .action((id: string) => guard(async () => { printJson(await getShipClient().backupDestinations.remove(id)); }));
destinationCmd.command("preflight-draft").argument("<file>", "JSON destination input; include id to reuse saved credentials")
  .description("Test destination settings before saving them")
  .action((file: string) => guard(async () => {
    const input = JSON.parse(readFileSync(file, "utf8")) as PreflightBackupDestinationInput;
    const result = await getShipClient().backupDestinations.preflightDraft(input);
    printJson(result);
    if (!result.ok) exitCommand(1);
  }));

// ─── parent ────────────────────────────────────────────────────────────────

export const backupCommand = new Command("backup")
  .description("Manage backups: policies, runs, restores, destinations")
  .addCommand(policyCmd)
  .addCommand(runCmd)
  .addCommand(restoreCmd)
  .addCommand(destinationCmd);
