/**
 * `openship ship` — Ship services on Kubernetes (deployed by Argo CD from
 * ship-apps). The server authorizes every call against your Authentik groups:
 * ship-<project> covers non-prod environments, ship-<project>-prod covers prod.
 *
 *   openship ship access                                  → GET  /api/ship/access
 *   openship ship logs <service> --env <env>              → GET  /api/ship/logs
 *   openship ship domain list <service> --env <env>       → GET  /api/ship/domains
 *   openship ship domain add <service> <host> --env <env> → POST /api/ship/domains
 *
 * Logs: the CLI sends only names, a time window and a line count; the server
 * builds the Loki query. Domains: the server opens a draft pull request on
 * ship-apps with your own GitHub credentials; it takes effect after review,
 * merge and the Argo CD sync. No Kubernetes credential is used or needed.
 */
import { Command, InvalidArgumentError } from "commander";
import chalk from "chalk";
import {
  SHIP_ENVIRONMENT_PATTERN,
  SHIP_LOGS_DEFAULT_LIMIT,
  SHIP_LOGS_MAX_LIMIT,
  SHIP_NAME_PATTERN,
  type ShipAccessResponse,
  type ShipDomainAddResponse,
  type ShipDomainsResponse,
  type ShipLogLine,
  type ShipLogsResponse,
} from "@repo/contracts";
import { getRemoteClient, ApiError } from "../lib/ship-client";
import { fail } from "../lib/cmd-helpers";
import { err, info, isJsonMode, ok, printJson, printJsonLine, printTable } from "../lib/output";

const NAME = new RegExp(SHIP_NAME_PATTERN);
const ENVIRONMENT = new RegExp(SHIP_ENVIRONMENT_PATTERN);
const FOLLOW_INTERVAL_MS = 2_000;
/** Loki ingestion lags by a few seconds; re-read this much and de-duplicate. */
const FOLLOW_LOOKBACK_NS = 15_000_000_000n;
const FOLLOW_MAX_FAILURES = 5;

function nameArg(kind: string, pattern: RegExp) {
  return (value: string) => {
    if (!pattern.test(value)) throw new InvalidArgumentError(`not a valid ${kind} name`);
    return value;
  };
}

function limitArg(value: string): number {
  const n = Number(value);
  if (!Number.isInteger(n) || n < 1 || n > SHIP_LOGS_MAX_LIMIT)
    throw new InvalidArgumentError(`must be an integer from 1 to ${SHIP_LOGS_MAX_LIMIT}`);
  return n;
}

function getAccess(): Promise<ShipAccessResponse> {
  return getRemoteClient().http.request<ShipAccessResponse>("/ship/access");
}

function getLogs(params: Record<string, string | number | undefined>): Promise<ShipLogsResponse> {
  const query = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) if (value !== undefined) query.set(key, String(value));
  return getRemoteClient().http.request<ShipLogsResponse>(`/ship/logs?${query}`);
}

/** With no --project, use the only project the caller can read. */
async function resolveProject(project: string | undefined): Promise<string> {
  if (project) return project;
  const projects = [...new Set((await getAccess()).scopes.map((scope) => scope.project))];
  if (projects.length === 1) return projects[0];
  if (projects.length === 0)
    throw new Error("You have no Ship access: your Authentik account is in no ship-<project> group.");
  throw new Error(`Pass --project; you can read: ${projects.join(", ")}`);
}

function render(line: ShipLogLine, raw: boolean): void {
  const text = line.line.endsWith("\n") ? line.line : line.line + "\n";
  if (raw) {
    process.stdout.write(text);
    return;
  }
  process.stdout.write(`${chalk.dim(line.time)} ${chalk.cyan(line.pod ?? "-")} ${text}`);
}

function lineKey(line: ShipLogLine): string {
  return `${line.ts}\u0000${line.pod}\u0000${line.container}\u0000${line.line}`;
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function follow(
  base: Record<string, string | number | undefined>,
  first: ShipLogsResponse,
  raw: boolean,
): Promise<never> {
  const floor = BigInt(Date.parse(first.start)) * 1_000_000n;
  const seen = new Map<string, bigint>();
  let cursor = BigInt(Date.parse(first.end)) * 1_000_000n;
  for (const line of first.lines) {
    const ts = BigInt(line.ts);
    seen.set(lineKey(line), ts);
    if (ts > cursor) cursor = ts;
  }
  let failures = 0;
  for (;;) {
    await sleep(FOLLOW_INTERVAL_MS);
    const start = cursor - FOLLOW_LOOKBACK_NS > floor ? cursor - FOLLOW_LOOKBACK_NS : floor;
    let page: ShipLogsResponse;
    try {
      page = await getLogs({ ...base, since: undefined, start: start.toString(), direction: "forward", limit: SHIP_LOGS_MAX_LIMIT });
      failures = 0;
    } catch (error) {
      // Access or input problems are final; upstream hiccups are retried.
      if (error instanceof ApiError && error.status >= 400 && error.status < 500) throw error;
      if (++failures >= FOLLOW_MAX_FAILURES) throw error;
      err(`  ${error instanceof Error ? error.message : String(error)} (retrying)`);
      continue;
    }
    for (const line of page.lines) {
      const key = lineKey(line);
      if (seen.has(key)) continue;
      const ts = BigInt(line.ts);
      seen.set(key, ts);
      if (ts > cursor) cursor = ts;
      if (isJsonMode()) printJsonLine(line);
      else render(line, raw);
    }
    for (const [key, ts] of seen) if (ts < cursor - FOLLOW_LOOKBACK_NS) seen.delete(key);
  }
}

export const shipCommand = new Command("ship").description(
  "Ship services on Kubernetes: logs and custom domains, authorized by your Authentik groups",
);

shipCommand
  .command("access")
  .description("Show which Ship projects and environments you can read, and the Authentik group behind each")
  .action(async () => {
    try {
      const access = await getAccess();
      if (isJsonMode()) return printJson(access);
      if (!access.scopes.length) {
        info("  No Ship access: your Authentik account is in no ship-<project> group.");
        return;
      }
      printTable(
        access.scopes.map((scope) => ({
          project: scope.project,
          environments: scope.environments === "prod" ? "prod" : "all except prod",
          group: scope.group,
        })),
      );
    } catch (error) {
      fail(error);
    }
  });

shipCommand
  .command("logs")
  .description("Show a Ship service's logs from Loki (newest lines of the window, oldest first)")
  .argument("<service>", "Service name", nameArg("service", NAME))
  .requiredOption("-e, --env <environment>", "Environment, e.g. dev or prod", nameArg("environment", ENVIRONMENT))
  .option("-p, --project <project>", "Ship project (defaults to your only readable project)", nameArg("project", NAME))
  .option("--since <duration>", "Window ending now: 30s, 15m, 6h, 2d (default 1h, at most 7d)")
  .option("--start <time>", "Window start: RFC 3339 time or Unix nanoseconds (instead of --since)")
  .option("--end <time>", "Window end: RFC 3339 time or Unix nanoseconds (default now)")
  .option("-n, --limit <lines>", `Lines to show, 1-${SHIP_LOGS_MAX_LIMIT}`, limitArg, SHIP_LOGS_DEFAULT_LIMIT)
  .option("-f, --follow", "Keep polling for new lines until interrupted")
  .option("--raw", "Print only the log text, without time and pod")
  .addHelpText(
    "after",
    "\nAccess: Authentik group ship-<project> reads every environment except prod;\n" +
      "ship-<project>-prod reads prod. Check yours with: openship ship access\n" +
      "\nExamples:\n  openship ship logs hello --env dev\n  openship ship logs hello --env dev --project demo --since 6h -n 500\n  openship ship logs hello --env dev -f",
  )
  .action(async (service: string, opts) => {
    try {
      if (opts.since && opts.start) throw new Error("Use either --since or --start, not both");
      if (opts.follow && opts.end) throw new Error("--follow reads up to now; drop --end");
      const project = await resolveProject(opts.project);
      const base = { project, environment: opts.env as string, service, since: opts.since, start: opts.start, end: opts.end };
      const first = await getLogs({ ...base, limit: opts.limit });
      if (isJsonMode() && !opts.follow) return printJson(first);
      if (!isJsonMode())
        info(`  ${first.query}  ${first.start} → ${first.end}${first.truncated ? `  (last ${first.lines.length} lines; use --since/-n for more)` : ""}`);
      for (const line of first.lines) {
        if (isJsonMode()) printJsonLine(line);
        else render(line, !!opts.raw);
      }
      if (!first.lines.length && !opts.follow) info("  (no log lines in this window)");
      if (opts.follow) await follow({ project, environment: base.environment, service }, first, !!opts.raw);
    } catch (error) {
      fail(error);
    }
  });

/* ------------------------------------------------------------------ */
/*  Custom domains                                                     */
/* ------------------------------------------------------------------ */

const HOST = /^(?=.{1,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/;

function hostArg(value: string): string {
  const host = value.trim().toLowerCase();
  if (!HOST.test(host) || /^[0-9]+$/.test(host.split(".").at(-1)!))
    throw new InvalidArgumentError("not a hostname such as app.example.com (no scheme, port, path or wildcard)");
  return host;
}

const domainCommand = shipCommand
  .command("domain")
  .description("Custom domains of a Ship service, changed through ship-apps pull requests");

domainCommand
  .command("list")
  .description("Show a service's custom domains on the ship-apps branch Argo CD syncs")
  .argument("<service>", "Service name", nameArg("service", NAME))
  .requiredOption("-e, --env <environment>", "Environment, e.g. dev or prod", nameArg("environment", ENVIRONMENT))
  .option("-p, --project <project>", "Ship project (defaults to your only accessible project)", nameArg("project", NAME))
  .action(async (service: string, opts) => {
    try {
      const project = await resolveProject(opts.project);
      const query = new URLSearchParams({ project, environment: opts.env, service });
      const result = await getRemoteClient().http.request<ShipDomainsResponse>(`/ship/domains?${query}`);
      if (isJsonMode()) return printJson(result);
      info(`  ${result.file} on ${result.branch} (the default <service>-<project> host is not listed)`);
      if (!result.hosts.length) info("  (no custom domains)");
      for (const host of result.hosts) process.stdout.write(host + "\n");
    } catch (error) {
      fail(error);
    }
  });

domainCommand
  .command("add")
  .description("Open a pull request adding a custom domain to a service (takes effect after merge and Argo CD sync)")
  .argument("<service>", "Service name", nameArg("service", NAME))
  .argument("<host>", "Hostname, e.g. app.example.com", hostArg)
  .requiredOption("-e, --env <environment>", "Environment, e.g. dev or prod", nameArg("environment", ENVIRONMENT))
  .option("-p, --project <project>", "Ship project (defaults to your only accessible project)", nameArg("project", NAME))
  .addHelpText(
    "after",
    "\nThe server adds the host to domain.hosts in the service's values.yaml and opens a draft\n" +
      "pull request on ship-apps with your own GitHub credentials (connect them once with\n" +
      "openship settings clone-token - --default). Review and merge it; Argo CD then adds the\n" +
      "host to the service's Ingress.\n\nExample:\n  openship ship domain add hello hello.example.com --env dev",
  )
  .action(async (service: string, host: string, opts) => {
    try {
      const project = await resolveProject(opts.project);
      const result = await getRemoteClient().http.request<ShipDomainAddResponse>("/ship/domains", {
        method: "POST",
        body: JSON.stringify({ project, environment: opts.env, service, host }),
      });
      if (isJsonMode()) return printJson(result);
      ok(`  Requested ${host} for ${project}/${opts.env}/${service}.`);
      if (result.pullRequestUrl) process.stdout.write(result.pullRequestUrl + "\n");
      else info(`  Branch ${result.changeBranch} was pushed; open its pull request in GitHub.`);
      info(`  Draft pull request: mark it ready, get it reviewed and merge. Argo CD then serves ${host}.`);
      info(`  Hosts after merge: ${result.hosts.join(", ")}`);
    } catch (error) {
      fail(error);
    }
  });
