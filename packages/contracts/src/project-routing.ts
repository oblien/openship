import { DeliveryTopologySchema } from "./delivery-topology";
import { HostingDomainsSchema, AttachHostingDomainInput, HostedAliasInput, DetachHostingDomainInput, ConfigureHostingDomainDnsInput, HostingDomainInput, HostingDomainDnsSchema } from "./hosting-domains";
import { Type, type Static } from "@sinclair/typebox";
import type { RouteRuleSpec } from "@repo/core";
import { CreateDomainResultSchema } from "./domains";
import { ResourceIdSchema, type DeploymentEvent } from "./deployment-resources";
import type { ResourceOperationSchema } from "./resource-operations";
import type { StreamOptions } from "./services";
import { RouteProtectionOptionsSchema, ProjectEdgePagesStatusSchema, UpdateProjectEdgePagesSchema } from "./edge-pages";

export interface ProjectRoutingStreamOptions extends StreamOptions {
  /** Read an existing repair without starting another one. */
  sessionId?: string;
  /** Reuse the result if a start request is retried after an uncertain response. */
  idempotencyKey?: string;
}
export interface ProjectRoutingStreams {
  retryRoutingStream(id: string, options?: ProjectRoutingStreamOptions): AsyncIterable<DeploymentEvent>;
}

const nullableString = Type.Union([Type.String(), Type.Null()]);
/** Display-only state of a hostname another subsystem permits this project to route.
 * No domain ID or verification credentials: ownership and certificate actions stay with it. */
export const ProjectRoutingClaimSchema = Type.Object({
  hostname: Type.String(),
  ownerType: nullableString,
  verified: Type.Union([Type.Boolean(), Type.Null()]),
  status: nullableString,
  sslStatus: nullableString,
  sslExpiresAt: nullableString,
  manualSsl: Type.Boolean(),
});
export type ProjectRoutingClaim = Static<typeof ProjectRoutingClaimSchema>;
export const ProjectRoutingRetrySchema = Type.Object({
  sessionId: Type.String(),
  status: Type.Union([Type.Literal("running"), Type.Literal("completed"), Type.Literal("failed")]),
  startedAt: Type.Number(),
  finishedAt: Type.Optional(Type.Number()),
});
export type ProjectRoutingRetry = Static<typeof ProjectRoutingRetrySchema>;
const list = Type.Optional(Type.Array(Type.String()));
export const RouteRuleSpecSchema = Type.Object({
  response: Type.Optional(Type.Object({
    match: Type.Union([Type.Literal("exact"), Type.Literal("prefix")]),
    status: Type.Integer({ minimum: 200, maximum: 599 }),
    contentType: Type.String(), body: Type.String(),
    headers: Type.Record(Type.String(), Type.String()),
    methods: Type.Array(Type.String()),
  })),
  rateLimit: Type.Optional(Type.Object({ rps: Type.Number(), burst: Type.Number(), key: Type.Optional(Type.Literal("ip")), status: Type.Optional(Type.Number()) })),
  ban: Type.Optional(Type.Object({ ips: list, cidrs: list, countries: list, userAgents: list, emptyUserAgent: Type.Optional(Type.Boolean()) })),
  access: Type.Optional(Type.Object({ allowCidrs: list, denyCidrs: list, allowCountries: list, methods: list })),
  hotlink: Type.Optional(Type.Object({ allowReferers: list, allowEmpty: Type.Optional(Type.Boolean()) })),
  block: Type.Optional(Type.Object({ status: Type.Optional(Type.Number()) })),
});
export const RouteRuleSchema = Type.Object({
  id: Type.String(), organizationId: Type.String(), projectId: Type.String(),
  domainId: nullableString, pathPrefix: nullableString, spec: RouteRuleSpecSchema,
  enabled: Type.Boolean(), createdAt: Type.String(), updatedAt: Type.String(),
  edgeApplied: Type.Optional(Type.Boolean({ description: "Mutation result: false means saved but edge publication is pending." })),
});
export type RouteRule = Static<typeof RouteRuleSchema>;
export const RouteRuleInputSchema = Type.Object({
  domainId: Type.Optional(nullableString), pathPrefix: Type.Optional(nullableString),
  // The retained edge sanitizer bounds lists, clamps values, and drops unsupported
  // fields. It remains the one normalization boundary for existing rule inputs.
  spec: Type.Optional(Type.Unsafe<RouteRuleSpec>(Type.Unknown())),
  enabled: Type.Optional(Type.Boolean()),
}, { additionalProperties: false });
export const UpdateRouteRuleInputSchema = Type.Composite([
  RouteRuleInputSchema, Type.Object({ ruleId: ResourceIdSchema }),
], { additionalProperties: false });

export const ServiceIncidentSchema = Type.Object({
  id: Type.String(), organizationId: Type.String(), projectId: nullableString, serviceId: nullableString,
  serviceKey: Type.String(), serviceName: Type.String(), serverId: nullableString, containerId: nullableString,
  kind: Type.Union([Type.Literal("unhealthy"), Type.Literal("crash_loop"), Type.Literal("down"), Type.Literal("server_unreachable")]),
  status: Type.String(), reason: nullableString, exitCode: Type.Union([Type.Integer(), Type.Null()]),
  restartCount: Type.Integer(), oomKilled: Type.Boolean(), confirmations: Type.Integer(), notifyCount: Type.Integer(),
  notifiedAt: nullableString, logExcerpt: nullableString, openedAt: Type.String(), resolvedAt: nullableString,
  lastSeenAt: Type.String(), createdAt: Type.String(), updatedAt: Type.String(),
});
export const ProjectIncidentsSchema = Type.Object({
  open: Type.Array(ServiceIncidentSchema), resolved: Type.Array(ServiceIncidentSchema),
  historyDays: Type.Integer(), serverUnreachable: Type.Union([ServiceIncidentSchema, Type.Null()]), watching: Type.Boolean(),
});
export const ConnectProjectDomainInputSchema = Type.Object({
  domain: Type.String({ minLength: 1, maxLength: 253 }), includeWww: Type.Optional(Type.Boolean()),
  externalIngress: Type.Optional(Type.Boolean()), operatorManagedOrigin: Type.Optional(Type.Boolean()),
  sslChallenge: Type.Optional(Type.Union([Type.Literal("http-01"), Type.Literal("dns-01")])),
}, { additionalProperties: false });
export const RouteProtectionStatusSchema = Type.Object({
  cloudflareOnly: Type.Optional(Type.Boolean()),
  hostname: Type.String(), enabled: Type.Boolean(),
  status: Type.Union([Type.Literal("pending"), Type.Literal("applied")]),
  options: Type.Optional(RouteProtectionOptionsSchema),
}, { additionalProperties: false });
export type RouteProtectionStatus = Static<typeof RouteProtectionStatusSchema>;
export const RouteProtectionInputSchema = Type.Union([
  Type.Object({ hostname: Type.String({ minLength: 1, maxLength: 253 }), action: Type.Literal("cloudflare"),
    cloudflareOnly: Type.Boolean() }, { additionalProperties: false }),
  Type.Object({ hostname: Type.String({ minLength: 1, maxLength: 253 }), action: Type.Literal("protect"),
    password: Type.String({ minLength: 12, maxLength: 256, writeOnly: true }),
    options: Type.Optional(RouteProtectionOptionsSchema) }, { additionalProperties: false }),
  Type.Object({ hostname: Type.String({ minLength: 1, maxLength: 253 }), action: Type.Literal("configure"),
    options: RouteProtectionOptionsSchema }, { additionalProperties: false }),
  Type.Object({ hostname: Type.String({ minLength: 1, maxLength: 253 }),
    action: Type.Union([Type.Literal("unlock"), Type.Literal("revoke"), Type.Literal("retry")]) }, { additionalProperties: false }),
]);
export type RouteProtectionInput = Static<typeof RouteProtectionInputSchema>;

const hostingRoutes = Type.Array(Type.Object({
  name: Type.String({ minLength: 1, maxLength: 255 }),
  path: Type.String({ minLength: 1, maxLength: 126 }),
  port: Type.Optional(Type.Integer({ minimum: 1, maximum: 65535 })),
  healthPath: Type.Optional(Type.String({ maxLength: 126 })),
  hostnames: Type.Optional(Type.Array(Type.String({ minLength: 1, maxLength: 128 }), { maxItems: 100 })),
}, { additionalProperties: false }), { maxItems: 100 });

export const UpdateHostingRoutesInput = Type.Object({
  deploymentId: ResourceIdSchema,
  live: hostingRoutes,
  saved: hostingRoutes,
  routes: hostingRoutes,
  confirmPublicAccessChange: Type.Boolean(),
  distributionRevision: Type.Optional(Type.String({ minLength: 1, maxLength: 256 })),
}, { additionalProperties: false });
export type UpdateHostingRoutesInput = Static<typeof UpdateHostingRoutesInput>;

export const ProjectRoutingSchemas = {
  updateHostingRoutes: { action: "write", input: UpdateHostingRoutesInput, output: Type.Object({ queued: Type.Boolean() }) },
  getDeliveryTopology: { action: "read", output: DeliveryTopologySchema },
  getHostingDomains: { action: "read", output: HostingDomainsSchema },
  setHostingPrimaryDomain: { action: "write", input: HostedAliasInput, output: HostingDomainsSchema },
  detachHostingDomain: { action: "write", input: DetachHostingDomainInput, output: HostingDomainsSchema },
  attachHostingDomain: { action: "write", input: AttachHostingDomainInput, output: HostingDomainsSchema },
  getHostingDomainDns: { action: "read", input: HostingDomainInput, output: HostingDomainDnsSchema },
  retryHostingDomainVerification: { action: "write", input: HostingDomainInput, output: Type.Object({
    queued: Type.Boolean(), phase: Type.Optional(Type.Union([Type.Literal("edge"), Type.Literal("certificate"), Type.Literal("dns")])),
  }) },
  configureHostingDomainDns: { action: "write", input: ConfigureHostingDomainDnsInput, output: HostingDomainDnsSchema },
  getEdgePages: { action: "read", output: ProjectEdgePagesStatusSchema },
  updateEdgePages: { action: "write", input: UpdateProjectEdgePagesSchema, output: ProjectEdgePagesStatusSchema },
  listRouteProtection: { action: "read", output: Type.Array(RouteProtectionStatusSchema) },
  changeRouteProtection: { action: "write", input: RouteProtectionInputSchema, output: RouteProtectionStatusSchema },
  listRouteRules: { action: "read", output: Type.Array(RouteRuleSchema) },
  createRouteRule: { action: "write", input: RouteRuleInputSchema, output: RouteRuleSchema },
  updateRouteRule: { action: "write", input: UpdateRouteRuleInputSchema, output: RouteRuleSchema },
  removeRouteRule: { action: "write", input: ResourceIdSchema, output: Type.Object({ success: Type.Literal(true), edgeApplied: Type.Optional(Type.Boolean()) }) },
  getIncidents: { action: "read", output: ProjectIncidentsSchema },
  connectDomain: { action: "write", input: ConnectProjectDomainInputSchema, output: Type.Composite([CreateDomainResultSchema, Type.Object({ success: Type.Literal(true) })]) },
} as const satisfies Record<string, ResourceOperationSchema>;

export type UpdateHostingRoutesResult = Static<typeof ProjectRoutingSchemas.updateHostingRoutes.output>;
export type RetryHostingDomainVerificationResult = Static<typeof ProjectRoutingSchemas.retryHostingDomainVerification.output>;
