import { ENVIRONMENTS } from "./constants";

export const SECRET_STORE_PROVIDERS = ["openbao", "infisical"] as const;
export type SecretStoreProvider = (typeof SECRET_STORE_PROVIDERS)[number];
export function isSecretStore(provider: string): provider is SecretStoreProvider {
  return SECRET_STORE_PROVIDERS.some((id) => provider === id);
}

/** Locator only. Authentication belongs to the organization's credential. */
export interface ExternalSecretRef {
  connectionId: string;
  path: string;
  field: string;
}

export interface ExternalSecretBinding extends ExternalSecretRef {
  key: string;
  serviceId: string | null;
}

export interface ExternalSecretPin extends ExternalSecretBinding {
  /** Workload that consumed this layer. Partial deployments can carry a different version on a sibling. */
  consumerId: string | null;
  version: number;
  identity: string;
}

export function secretStoreGrants(input: string) {
  return input
    .trim()
    .split(/[\s,]+/)
    .filter(Boolean);
}

export function validSecretStoreGrant(value: string) {
  const [project, environment, ...extra] = value.split("/");
  return (
    /^[a-zA-Z0-9_-]+$/.test(project) && !extra.length && ENVIRONMENTS.some((e) => e === environment)
  );
}

export function grantsSecretStore(grants: string, project: string, environment: string) {
  return secretStoreGrants(grants).includes(project + "/" + environment);
}
