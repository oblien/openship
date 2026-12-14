import { INFRASTRUCTURE_PROVIDERS, type InfrastructureProviderId } from "@repo/core";

const guides: Partial<Record<InfrastructureProviderId, string>> = {
  digitalocean: "https://docs.digitalocean.com/products/droplets/how-to/connect-with-ssh/",
  "hetzner-cloud":
    "https://docs.hetzner.com/cloud/servers/getting-started/connecting-to-the-server/",
  ovh: "https://github.com/ovh/docs/blob/develop/pages/public_cloud/compute/public-cloud-first-steps/guide.en-gb.md#step-5-connect-to-the-instance",
};

export const sshServerProviders = INFRASTRUCTURE_PROVIDERS.flatMap(({ id, name }) => {
  const guide = guides[id];
  return guide ? [{ id, name, guide }] : [];
});

export function sshServerSetupHref(provider: InfrastructureProviderId, from?: "integrations" | "providers") {
  const query = new URLSearchParams({ provider });
  if (from) query.set("from", from);
  return `/servers/new?${query}#server-connection`;
}
