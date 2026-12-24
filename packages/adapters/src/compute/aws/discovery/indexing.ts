import { createHmac } from "node:crypto";
import { diagnostics } from "@repo/core/diagnostics";
import {
  awsGlobalImports,
  discoveryKey,
  gatewayPriority,
  type AwsImportKind,
  type DiscoveryIssue,
  type DiscoveryPage,
  type DiscoveryResource,
  type ProviderResource,
} from "@repo/core";

/** Short-lived adapter data. Provider identifiers are joined exactly, never by substring.
 * No tags, raw environment values or SDK objects may cross the adapter boundary. */
export type Facts = {
  aliases?: (string | undefined)[];
  targets?: Target[];
  monthlyUsd?: number;
  service?: string;
  group?: DiscoveryResource["group"];
};
export type Target = {
  ref?: string;
  label: string;
  inferred?: boolean;
  reverse?: boolean;
  supporting?: boolean;
};
export const dns = (value?: string) =>
  value
    ? "dns:" +
      value
        .toLowerCase()
        .replace(/\.$/, "")
        .replace(/^dualstack\./, "")
    : undefined;
export const functionRef = (value?: string) =>
  value?.match(/^(arn:aws:lambda:[a-z0-9-]+:\d{12}:function:[\w-]+)(?::[\w$-]+)?$/)?.[1] ??
  value?.match(
    /^arn:aws:apigateway:[a-z0-9-]+:lambda:path\/[\d-]+\/functions\/(arn:aws:lambda:[a-z0-9-]+:\d{12}:function:[\w-]+)(?::[\w$-]+)?\/invocations$/,
  )?.[1];
export const taskRef = (cluster?: string, revision?: string) =>
  cluster && revision ? JSON.stringify(["task", cluster, revision]) : undefined;
export const certificate = (arn?: string): Target => ({ ref: arn, label: "TLS", supporting: true });
export const ref = (value: string | undefined, label: string, reverse = false): Target => ({
  ref: value,
  label,
  reverse,
});
const priority: Partial<Record<AwsImportKind, number>> = {
  ecs: 10,
  lambda: 9,
  "lambda-web": 9,
  apprunner: 8,
  beanstalk: 8,
  amplify: 8,
  eks: 7,
  ec2: 6,
  s3: 5,
  cloudfront: gatewayPriority,
  apigateway: gatewayPriority,
  apigatewayv2: gatewayPriority,
};

function issue(source: string, error: unknown): DiscoveryIssue {
  const name = error instanceof Error ? error.name : "";
  if (error && typeof error === "object" && "statusCode" in error && error.statusCode === 403)
    return { source, reason: "denied" };
  return {
    source,
    reason: /AccessDenied|Forbidden|Unauthorized|NotAuthorized/.test(name)
      ? "denied"
      : /Abort|Timeout/.test(name)
        ? "timeout"
        : error instanceof Error && error.message === "Inventory limit exceeded"
          ? "limit"
          : "unavailable",
  };
}
// Only report the operation label and category. Raw SDK failures can contain
// account identifiers and request data. Restricted roles and scan limits are
// expected outcomes and are already surfaced in the scan results.
export function reportFailure(source: string, error: unknown): DiscoveryIssue {
  const result = issue(source, error);
  if (result.reason === "unavailable" || result.reason === "timeout")
    diagnostics.warn("adapters/aws/discovery", result.source, result.reason);
  return result;
}

export class DiscoveryIndex {
  private readonly entries = new Map<string, { node: DiscoveryResource; aliases: string[] }>();
  readonly issues = new Map<string, DiscoveryIssue>();
  readonly vpcOrigins = new Map<string, string[]>();
  readonly groups = new Map<string, NonNullable<DiscoveryResource["group"]>>();
  private readonly relationships: { source: string; target: Target }[] = [];
  private readonly redirects = new Map<string, Set<string>>();
  redirect(alias: string, destination: string) {
    const set = this.redirects.get(destination) ?? new Set<string>();
    set.add(alias);
    this.redirects.set(destination, set);
  }
  private digest: (s: string) => string;
  constructor(
    readonly region: string,
    key: string,
    readonly account: string,
  ) {
    this.digest = (value) => createHmac("sha256", key).update(value).digest("hex");
  }
  get size() {
    return this.entries.size;
  }
  token(value: string) {
    return this.digest("group:" + value);
  }
  async attempt(source: string, run: () => Promise<unknown>) {
    try {
      await run();
    } catch (error) {
      this.issues.set(source, reportFailure(source, error));
    }
  }
  limited(source: string) {
    this.issues.set(source, { source, reason: "limit" });
  }
  add(kind: AwsImportKind, item: ProviderResource, facts: Facts = {}) {
    const node: DiscoveryResource = {
      ...item,
      kind,
      region: awsGlobalImports.has(kind) ? undefined : this.region,
      service: facts.service,
      priority: priority[kind] ?? 0,
      addresses: [],
      targets: [],
      monthlyUsd: facts.monthlyUsd,
      group: facts.group,
    };
    const key = discoveryKey(node);
    if (this.entries.has(key)) return;
    if (this.entries.size >= 5000) {
      this.limited(kind);
      return;
    }
    const aliases = [
      ...new Set(
        [...(facts.service ? [] : [item.id]), ...(facts.aliases ?? [])].filter(
          (v): v is string => !!v,
        ),
      ),
    ];
    if (aliases.length > 128) {
      aliases.length = 128;
      this.limited(kind);
    }
    node.addresses = aliases.map(this.digest);
    for (const target of facts.targets ?? []) this.append(node, target);
    this.entries.set(key, { node, aliases });
  }
  addTarget(source: string, target: Target) {
    if (!target.ref) return;
    if (this.relationships.length >= 10_000) {
      this.limited("Connections");
      return;
    }
    this.relationships.push({ source, target });
  }
  private append(node: DiscoveryResource, target: Target) {
    if (!target.ref) return;
    if (node.targets.length >= 128) {
      this.limited(node.kind);
      return;
    }
    node.targets.push({
      address: this.digest(target.ref),
      label: target.label,
      reverse: target.reverse,
      inferred: target.inferred,
      supporting: target.supporting,
    });
  }
  result(): DiscoveryPage {
    const byAddress = new Map<string, DiscoveryResource | null>();
    for (const { node, aliases } of this.entries.values()) {
      const physical = [...aliases];
      if (
        ["lambda", "sqs", "dynamodb", "beanstalk", "elasticache", "eks", "rule", "rds"].includes(
          node.kind,
        )
      )
        physical.push(node.name);
      for (const id of physical) {
        const stack = this.groups.get(node.kind + ":" + id);
        if (stack) node.group = stack;
      }
      for (const v of aliases) {
        for (const alias of this.redirects.get(v) ?? []) node.addresses.push(this.digest(alias));
        const group = this.groups.get(v);
        if (group && (!node.group || group.by === "tag")) node.group = group;
        byAddress.set(v, byAddress.has(v) ? null : node);
      }
    }
    for (const { source, target } of this.relationships) {
      const node = byAddress.get(source);
      if (node) this.append(node, target);
    }
    // Inferred bindings are regional. Do not even expose a digest of a
    // non-matching environment value to a discovery caller.
    const resources = Array.from(this.entries.values(), (entry) => entry.node);
    const addresses = new Set(resources.flatMap((r) => r.addresses));
    for (const node of resources)
      node.targets = node.targets.filter((t) => !t.inferred || addresses.has(t.address));
    return { resources, issues: [...this.issues.values()] };
  }
}
