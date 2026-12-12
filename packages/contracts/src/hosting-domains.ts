import { Type, type Static } from "@sinclair/typebox";

import { DnsReplacementReview } from "./dns-inputs";

const hostname = Type.String({ minLength: 1, maxLength: 253 });
export const HostingDomainInput = Type.Object({ hostname }, { additionalProperties: false });
export const ConfigureHostingDomainDnsInput = Type.Object(
  {
    hostname,
    proxied: Type.Optional(Type.Boolean()),
  },
  { additionalProperties: false },
);
export const DeploymentHostname = Type.Object({
  hostname,
  replacement: Type.Optional(DnsReplacementReview),
  dnsCredentialId: Type.Optional(Type.String({ minLength: 1, maxLength: 128 })),
}, { additionalProperties: false });
export const AttachHostingDomainInput = Type.Object(
  {
    ...DeploymentHostname.properties,
    revision: Type.String({ minLength: 1, maxLength: 256 }),
    certificateRef: Type.Optional(Type.String({ maxLength: 256 })),
  },
  { additionalProperties: false },
);
export type AttachHostingDomainInput = Static<typeof AttachHostingDomainInput>;
export const HostedAliasInput = Type.Pick(AttachHostingDomainInput, ["hostname", "revision"], { additionalProperties: false });
export type HostedAliasInput = Static<typeof HostedAliasInput>;
export const DetachHostingDomainInput = HostedAliasInput;
const domainSetupPhase = Type.Union([
  Type.Literal("certificate"), Type.Literal("edge"), Type.Literal("dns"), Type.Literal("failed"),
]);
export type HostingDomainSetupPhase = Static<typeof domainSetupPhase>;
const validationRecord = Type.Object({ hostname, name: hostname, value: hostname });
export type HostingValidationRecord = Static<typeof validationRecord>;
export const HostingDomainsSchema = Type.Object({
  domain: hostname,
  aliases: Type.Array(hostname),
  primaryHostname: Type.Optional(hostname),
  defaultAddressDisabled: Type.Optional(Type.Boolean()),
  verification: Type.Optional(Type.Object({
    hostnames: Type.Array(hostname), phase: domainSetupPhase, detail: Type.Optional(Type.String()),
    defaultAddressEnabled: Type.Optional(Type.Boolean()),
    replacementHostname: Type.Optional(hostname),
    removeDefaultAfter: Type.Optional(hostname),
    events: Type.Optional(Type.Array(Type.Object({ at: Type.Number(), message: Type.String() }))),
    validationRecords: Type.Optional(Type.Array(validationRecord)),
  })),
  revision: Type.String(),
  pending: Type.Boolean(),
  certificateSetup: Type.Optional(Type.Object({ kind: Type.Literal("acm"), consoleUrl: Type.String() })),
  consoleUrl: Type.String(),
});
export const HostingDomainDnsSchema = Type.Object({
  hostname,
  target: hostname,
  record: Type.Union([Type.Literal("CNAME"), Type.Literal("ALIAS")]),
  state: Type.Union([
    Type.Literal("manual"),
    Type.Literal("missing"),
    Type.Literal("configured"),
    Type.Literal("conflict"),
  ]),
  provider: Type.Optional(Type.String()),
  proxy: Type.Optional(Type.Literal("cloudflare")),
  canCreate: Type.Boolean(),
  canProxy: Type.Boolean(),
  dnsUrl: Type.Optional(Type.String()),
  rulesUrl: Type.Optional(Type.String()),
});
export type HostingDomains = Static<typeof HostingDomainsSchema>;
export type HostingDomainDns = Static<typeof HostingDomainDnsSchema>;
