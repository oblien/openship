import { WorkerOwnership } from "./compute/cloudflare/ownership";
import { Type, type Static } from "@sinclair/typebox";
import {
  maxRelatedResources,
  providerChangeKinds,
  providerImportKinds,
  isProviderProjectKind,
  importProviders,
  type ProviderImportKind,
} from "@repo/core";
import type { ResourceOperationSchema } from "./resource-operations";

const text = Type.String();
const optional = Type.Optional(text);
const id = Type.String({ minLength: 1, maxLength: 512 });
const strict = { additionalProperties: false };
const provider = Type.Union(importProviders.map((p) => Type.Literal(p)));
const kind = Type.Union(
  importProviders.flatMap((p) =>
    Object.keys(providerImportKinds[p]).map((k) => Type.Literal(k as ProviderImportKind)),
  ),
);
const region = Type.Optional(Type.String({ minLength: 1, maxLength: 32 }));
const selection = { connectionId: id, provider, kind, region };
const resource = {
  id,
  name: text,
  status: text,
  detail: optional,
  revision: optional,
  managed: Type.Optional(Type.Boolean()),
};
const dataKind = Type.Union([
  Type.Literal("rds"),
  Type.Literal("elasticache"),
  Type.Literal("efs"),
]);
const serviceNames = Type.Array(
  Type.String({ minLength: 1, maxLength: 255, pattern: "^[a-zA-Z0-9_-]+$" }),
  { minItems: 1, maxItems: 100, uniqueItems: true },
);
const ecsSelection = Type.Object(
  {
    services: serviceNames,
    resources: Type.Array(Type.Object({ id, kind: dataKind, services: serviceNames }, strict), {
      maxItems: 100,
    }),
  },
  strict,
);
const number = Type.Integer({ minimum: 0 });
const strings = Type.Array(text);
const ecs = Type.Object(
  {
    services: Type.Array(
      Type.Object(
        {
          name: text,
          id,
          createdAt: optional,
          revision: optional,
          launch: text,
          desired: number,
          running: number,
          cpu: Type.Optional(number),
          memory: Type.Optional(number),
          projectId: Type.Optional(id),
          containers: Type.Array(
            Type.Object(
              {
                name: text,
                image: optional,
                ports: strings,
                variables: strings,
                customStartup: Type.Boolean(),
                storage: Type.Boolean(),
              },
              strict,
            ),
          ),
          dependsOn: strings,
          routes: Type.Array(
            Type.Object({ target: text, port: number, container: text, rules: strings }, strict),
          ),
        },
        strict,
      ),
    ),
    resources: Type.Array(Type.Object({ ...resource, kind: dataKind, services: strings }, strict)),
  },
  strict,
);
const related = Type.Optional(
  Type.Array(Type.Object({ kind, region, id }, strict), { maxItems: maxRelatedResources }),
);
const discoveryIssue = Type.Object(
  {
    source: text,
    reason: Type.Union([
      Type.Literal("denied"),
      Type.Literal("unavailable"),
      Type.Literal("limit"),
      Type.Literal("timeout"),
    ]),
  },
  strict,
);
const discoveryResource = Type.Object(
  {
    ...resource,
    kind,
    region,
    service: optional,
    projectId: Type.Optional(id),
    addresses: strings,
    targets: Type.Array(
      Type.Object(
        {
          address: text,
          label: text,
          inferred: Type.Optional(Type.Boolean()),
          reverse: Type.Optional(Type.Boolean()),
          supporting: Type.Optional(Type.Boolean()),
        },
        strict,
      ),
    ),
    group: Type.Optional(
      Type.Object(
        { id, name: text, by: Type.Union([Type.Literal("stack"), Type.Literal("tag")]) },
        strict,
      ),
    ),
    monthlyUsd: Type.Optional(Type.Number({ minimum: 0 })),
    priority: number,
  },
  strict,
);
const inspection = {
  related: Type.Optional(Type.Array(Type.Object({ ...resource, kind, region }, strict))),
  ecs: Type.Optional(ecs),
  ...resource,
  consoleUrl: text,
  domains: Type.Array(text),
  variables: Type.Array(text),
  components: Type.Array(Type.Object({ name: text, detail: text }, strict)),
  releases: Type.Array(Type.Object({ id: text, detail: optional, createdAt: optional }, strict)),
  warnings: Type.Array(text),
};
const changeKind = Type.Union(providerChangeKinds.map((k) => Type.Literal(k)));
const change = { kind: changeKind, target: id, value: Type.Optional(id) };
const control = Type.Object(
  {
    kind: changeKind,
    target: id,
    current: text,
    choices: Type.Optional(Type.Array(Type.Object({ id, detail: optional }, strict))),
  },
  strict,
);
export const ProviderImportSchema = Type.Object(
  {
    ...inspection,
    provider,
    kind,
    region,
    identity: id,
    clusterIdentity: Type.Optional(id),
    syncedAt: text,
    change: Type.Optional(
      Type.Object(
        {
          ...change,
          startedAt: text,
          status: Type.Union([
            Type.Literal("sending"),
            Type.Literal("accepted"),
            Type.Literal("unknown"),
          ]),
        },
        strict,
      ),
    ),
    credentialId: id,
  },
  strict,
);
const projectKind = Type.Union(
  importProviders.flatMap((p) =>
    Object.keys(providerImportKinds[p])
      .filter(isProviderProjectKind)
      .map((k) => Type.Literal(k)),
  ),
);
const review = {
  ...selection,
  kind: projectKind,
  resourceId: id,
  ecs: Type.Optional(ecsSelection),
  related,
};
const link = Type.Object(
  { projectId: id, identity: Type.String({ pattern: "^[a-f0-9]{64}$" }) },
  strict,
);
const controlScope = { ...link.properties, service: Type.Optional(id) };
export const ProviderImportSchemas = {
  providerControls: {
    action: "read",
    input: Type.Object(controlScope, strict),
    output: Type.Object({ proof: id, controls: Type.Array(control) }, strict),
  },
  changeProvider: {
    action: "write",
    input: Type.Object(
      { ...controlScope, ...change, proof: id, confirmed: Type.Literal(true) },
      strict,
    ),
    output: ProviderImportSchema,
  },
  discoverProvider: {
    action: "read",
    input: Type.Object(
      {
        connectionId: id,
        provider,
        page: Type.Optional(Type.Object({ scope: id, ticket: id }, strict)),
      },
      strict,
    ),
    output: Type.Object(
      {
        pages: Type.Array(Type.Object({ scope: id, ticket: id }, strict)),
        resources: Type.Array(discoveryResource),
        issues: Type.Array(discoveryIssue),
      },
      strict,
    ),
  },
  providerInventory: {
    action: "read",
    input: Type.Object(selection, strict),
    output: Type.Array(
      Type.Object(
        { ...resource, projectId: Type.Optional(id), ownership: WorkerOwnership },
        strict,
      ),
    ),
  },
  reviewProvider: {
    action: "read",
    input: Type.Object(review, strict),
    output: Type.Object(
      { deployment: Type.Object(inspection, strict), proof: Type.Optional(id) },
      strict,
    ),
  },
  importProvider: {
    action: "write",
    input: Type.Object(
      {
        ...review,
        asDraft: Type.Optional(Type.Boolean()),
        containers: Type.Optional(
          Type.Array(Type.Object({ service: id, container: id }, strict), {
            minItems: 1,
            maxItems: 32,
          }),
        ),
        proof: id,
        name: Type.String({ minLength: 1, maxLength: 100 }),
      },
      strict,
    ),
    output: Type.Object({ projectId: id }, strict),
  },
  refreshProvider: {
    action: "write",
    input: link,
    output: ProviderImportSchema,
  },
  unlinkProvider: {
    action: "write",
    input: link,
    output: Type.Object({ success: Type.Literal(true) }, strict),
  },
} as const satisfies Record<string, ResourceOperationSchema>;
export type ProviderDiscoveryInput = Static<typeof ProviderImportSchemas.discoverProvider.input>;
export type ProviderDiscoveryResult = Static<typeof ProviderImportSchemas.discoverProvider.output>;
export type ProviderControlInput = Static<typeof ProviderImportSchemas.providerControls.input>;
export type ProviderChangeInput = Static<typeof ProviderImportSchemas.changeProvider.input>;
export type ProviderSelection = Static<typeof ProviderImportSchemas.providerInventory.input>;
export type ProviderReviewInput = Static<typeof ProviderImportSchemas.reviewProvider.input>;
export type ProviderImportInput = Static<typeof ProviderImportSchemas.importProvider.input>;
export type ProviderLinkInput = Static<typeof link>;
