import type {
  DiscoveryPlan,
  DiscoveryPage,
  EcsSelection,
  ProviderControl,
  ProviderImport,
  ProviderImportKind,
  ProviderInspection,
  ProviderResource,
} from "@repo/core";

/** Only the adapter sees provider write handles. Requests select from live controls. */
export interface ProviderOperation {
  control: ProviderControl;
  state: string;
  /** Read-only final check after this submission owns the project snapshot. */
  beforeApply?: () => Promise<void>;
  apply: (value: string | undefined, requestId: string) => Promise<void>;
}

export interface ProviderImportDriver {
  operations?(link: ProviderImport, service?: string): Promise<ProviderOperation[]>;
  account: string;
  discovery?: {
    plan(): Promise<DiscoveryPlan>;
    scan(scope: string, key: string): Promise<DiscoveryPage>;
  };
  list(kind: ProviderImportKind): Promise<ProviderResource[]>;
  // Resources are always obtained from this account's inventory, never from a request body.
  inspect(
    kind: ProviderImportKind,
    resource: ProviderResource,
    selection?: EcsSelection,
  ): Promise<ProviderInspection>;
}

export function inspection(resource: ProviderResource, consoleUrl: string): ProviderInspection {
  return {
    ...resource,
    consoleUrl,
    domains: [],
    components: [],
    variables: [],
    releases: [],
    warnings: [],
  };
}
export function hostnames(names: (string | undefined)[]) {
  return [
    ...new Set(
      names.filter(
        (n): n is string =>
          !!n &&
          n.length <= 253 &&
          /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/i.test(n),
      ),
    ),
  ];
}
export function variableNames(names: (string | undefined)[]) {
  return [
    ...new Set(names.filter((n): n is string => !!n && /^[a-z_][a-z_0-9.-]{0,255}$/i.test(n))),
  ].sort();
}
