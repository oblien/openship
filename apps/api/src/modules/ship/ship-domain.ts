/**
 * Ship custom domains: pure helpers for hostname validation and for editing a
 * service's values.yaml in ship-apps (`domain.hosts`). The Ship chart renders
 * the default host and every entry of `domain.hosts` into the service's Ingress.
 */
import { isSeq, isMap, parseDocument, type YAMLSeq } from "yaml";
import { ValidationError } from "@repo/core";

const LABEL = /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/;

/** Lowercase DNS name with at least two labels; no wildcard, no IP address, no trailing dot. */
export function isShipHost(value: string): boolean {
  if (value.length > 253 || value !== value.toLowerCase()) return false;
  const labels = value.split(".");
  if (labels.length < 2 || !labels.every((label) => LABEL.test(label))) return false;
  // An all-numeric last label is an IPv4 address or not a public name.
  return !/^[0-9]+$/.test(labels[labels.length - 1]);
}

export function parseShipHost(value: string | undefined): string {
  const host = (value ?? "").trim();
  if (!isShipHost(host))
    throw new ValidationError(
      `Invalid host "${host}": use a lowercase DNS name such as app.example.com (no scheme, port, path or wildcard)`,
    );
  return host;
}

function parseValues(text: string) {
  const doc = parseDocument(text);
  if (doc.errors.length)
    throw new ValidationError(`The service's values.yaml is not valid YAML: ${doc.errors[0].message}`);
  if (doc.contents !== null && !isMap(doc.contents))
    throw new ValidationError("The service's values.yaml must be a mapping");
  const domain = doc.get("domain");
  if (domain !== undefined && domain !== null && !isMap(domain))
    throw new ValidationError("domain in values.yaml must be a mapping");
  const hosts = doc.getIn(["domain", "hosts"]);
  if (hosts !== undefined && hosts !== null && !isSeq(hosts))
    throw new ValidationError("domain.hosts in values.yaml must be a list");
  return { doc, hosts: hosts as YAMLSeq | null | undefined };
}

/** Custom hosts currently configured in a values.yaml (the default host is not listed there). */
export function shipHostsFromValues(text: string): string[] {
  const { hosts } = parseValues(text);
  return hosts ? hosts.items.map((item) => String((item as { value?: unknown })?.value ?? item)) : [];
}

/**
 * Add `host` to `domain.hosts`, keeping comments and the rest of the file as
 * they are. An empty flow list (`hosts: []`) becomes a block list.
 */
export function addShipHost(text: string, host: string): { content: string; hosts: string[]; changed: boolean } {
  const { doc, hosts } = parseValues(text);
  const current = hosts ? shipHostsFromValues(text) : [];
  if (current.includes(host)) return { content: text, hosts: current, changed: false };
  if (hosts) {
    if (hosts.flow && hosts.items.length === 0) hosts.flow = false;
    hosts.add(doc.createNode(host));
  } else {
    doc.setIn(["domain", "hosts"], doc.createNode([host]));
  }
  // lineWidth 0: never fold long values such as digest-pinned image references.
  return { content: doc.toString({ lineWidth: 0 }), hosts: [...current, host], changed: true };
}
