/** Server acquisition adapters publish only destinations they can fulfill. */
export interface ServerPurchaseProvider {
  id: string;
  label: string;
  regions: readonly { id: string; label: string }[];
  checkout: { origin: string; path: string; tokenPrefix: string };
}

export function serverDestination(
  providers: readonly ServerPurchaseProvider[],
  input: { provider: string; region: string },
) {
  const provider = providers.find((item) => item.id === input.provider);
  const region = provider?.regions.find((item) => item.id === input.region);
  return provider && region ? { provider, region } : null;
}

/** Only a registered adapter may define the checkout host and one-time link shape. */
export function serverCheckoutLink(checkout: ServerPurchaseProvider["checkout"], value: string) {
  const link = new URL(value);
  const prefix = "#" + checkout.tokenPrefix;
  if (
    link.protocol !== "https:" ||
    link.origin !== checkout.origin ||
    link.pathname !== checkout.path ||
    link.username ||
    link.password ||
    link.search ||
    !link.hash.startsWith(prefix) ||
    !/^[A-Za-z0-9_-]{43}$/.test(link.hash.slice(prefix.length))
  )
    throw new Error("The provider returned an invalid purchase link.");
  return link;
}
