/** Logical MySQL and MariaDB backups share the mysql_dump SQL artifact format. */

import { isDbImage, normalizeImageRef, payloadSpec, shellQuote } from "@repo/core";
import { registerProducer } from "../registry";
import { yieldArtifact } from "../common/artifact-stream";
import {
  codecSuffix,
  detectDumpCodec,
  recordedCodec,
  safeDumpCommand,
  safeRestoreCommand,
} from "../common/dump-pipeline";
import type {
  Artifact,
  ArtifactRef,
  BackupExecutor,
  BackupProducer,
  ProducerOpts,
  RestoreOpts,
  ServiceHandle,
} from "../types";
import { canExecInService } from "../common/exec-target";

function isMariaDb(service: ServiceHandle): boolean {
  return /^mariadb(?::|$)/i.test(normalizeImageRef(service.image ?? ""));
}

// Match the MariaDB image entrypoint: native settings take precedence per
// field, with the older MYSQL_* names still accepted.
function mysqlEnvironment(service: ServiceHandle): Record<string, string> {
  const { env } = service;
  if (!isMariaDb(service)) return env;
  return {
    MYSQL_ROOT_PASSWORD: env.MARIADB_ROOT_PASSWORD || env.MYSQL_ROOT_PASSWORD,
    MYSQL_USER: env.MARIADB_USER || env.MYSQL_USER,
    MYSQL_PASSWORD: env.MARIADB_PASSWORD || env.MYSQL_PASSWORD,
    MYSQL_DATABASE: env.MARIADB_DATABASE || env.MYSQL_DATABASE,
  };
}

// Resolve the tool on the machine doing the work. Only fall back when a
// binary is absent. A failed import may already have applied some SQL.
function clientSetup(service: ServiceHandle, password: string, operation: "dump" | "restore"): string {
  const mysql = operation === "dump" ? "mysqldump" : "mysql";
  const maria = operation === "dump" ? "mariadb-dump" : "mariadb";
  const [preferred, fallback] = isMariaDb(service) ? [maria, mysql] : [mysql, maria];
  return [
    `client=$(command -v ${preferred} || command -v ${fallback}) || {`,
    `  echo "Neither ${preferred} nor ${fallback} is installed" >&2; exit 127`,
    "}",
    `export MYSQL_PWD=${shellQuote(password)}`,
  ].join("\n");
}

export function mysqlCredentials(env: Record<string, string>): { user: string; password: string } {
  if (env.MYSQL_ROOT_PASSWORD) {
    return { user: "root", password: env.MYSQL_ROOT_PASSWORD };
  }
  return { user: env.MYSQL_USER ?? "root", password: env.MYSQL_PASSWORD ?? "" };
}

class MysqlDumpProducerImpl implements BackupProducer {
  readonly kind = "mysql_dump" as const;

  detects(service: ServiceHandle): boolean {
    if (!isDbImage(service.image, "mysql_dump")) return false;
    return canExecInService(service) && !!mysqlCredentials(mysqlEnvironment(service)).password;
  }

  async *produce(
    service: ServiceHandle,
    executor: BackupExecutor,
    _opts: ProducerOpts,
  ): AsyncIterable<Artifact> {
    const env = mysqlEnvironment(service);
    const { user, password } = mysqlCredentials(env);
    // If a specific DB isn't named, dump all-databases.
    const db = env.MYSQL_DATABASE ?? "";
    const dbArg = db ? `--databases ${shellQuote(db)}` : "--all-databases";

    // mysqldump emits plain SQL, so unlike pg_dump/mongodump it has no format of
    // its own to compress into — this is the one producer that genuinely needs an
    // external codec, and the one where it matters most (SQL text compresses
    // roughly an order of magnitude, and #633's report is a 110 GB MySQL dump).
    //
    // So the codec is PROBED rather than assumed. `zstd` happens to be present on
    // MariaDB images (its server packages pull it in for mariadb-backup) which is
    // why this worked at all, but it is absent from plenty of others, and a missing
    // compressor used to be invisible: the pipeline reported ITS status, not
    // mysqldump's. safeDumpCommand fixes the status; the probe fixes the assumption.
    const codec = await detectDumpCodec(service, executor);
    // Events stay out of the dump unless requested. Tables and routines still
    // restore, so a missing schedule is a silent data loss. A client that
    // cannot read events must fail the backup rather than omit them.
    const cmd = safeDumpCommand(
      `"$client" --events --single-transaction --routines --triggers -u ${shellQuote(user)} ${dbArg}`,
      codec,
      clientSetup(service, password, "dump"),
    );
    const { stdout, awaitExit } = await executor.execStream(service, cmd);

    yield* yieldArtifact({
      name: `mysql-dump.sql${codecSuffix(codec)}`,
      stream: stdout,
      payloadKind: "mysql_dump",
      metadata: {
        mysqlUser: user,
        mysqlDatabase: db || "(all)",
        compression: codec,
      },
    }, awaitExit, exit => `MySQL/MariaDB dump exited ${exit.code}: ${exit.stderr.slice(0, 500)}`);
  }

  async restore(
    service: ServiceHandle,
    executor: BackupExecutor,
    artifact: ArtifactRef,
    _opts: RestoreOpts,
  ): Promise<void> {
    const { user, password } = mysqlCredentials(mysqlEnvironment(service));

    // One `sh -c` level, and the decompressor comes from what the capture recorded
    // rather than being hardcoded to zstd — a gzip-compressed dump fed to `zstd -d`
    // restores nothing. `export` so MYSQL_PWD reaches mysql even as the second
    // process in a pipeline; the shorthand `VAR=x cmd1 | cmd2` would only set it on
    // the decompressor.
    const codec = recordedCodec(artifact.metadata.compression);
    const cmd = safeRestoreCommand(
      codec,
      `"$client" -u ${shellQuote(user)}`,
      clientSetup(service, password, "restore"),
    );

    const body = await artifact.open();
    const exit = await executor.pipeIntoCommand(service, cmd, body, {
      // Ceiling from the catalog, so the number is not a per-producer literal.
      timeoutMs: payloadSpec("mysql_dump").restoreTimeoutMs,
    });
    if (exit.code !== 0) {
      throw new Error(`MySQL/MariaDB restore exited ${exit.code}: ${exit.stderr.slice(0, 500)}`);
    }
  }
}

export const MysqlDumpProducer = new MysqlDumpProducerImpl();
registerProducer(MysqlDumpProducer);
