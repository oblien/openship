import { isEdgeDownMessage } from "@repo/adapters";

const retryPrefix = "Retry from the Domains tab: ";
// Compose diagnostics can contain semicolons within a single error.
const issueSeparator = " • ";

/**
 * Shared routing/TLS advisory for a deploy whose workloads succeeded. Connection
 * errors don't prove an existing route or certificate stopped serving. Preserve
 * the specific failure and only prescribe an edge restart when it is known down.
 */
export function routeIssuesWarning(issues: string[], tlsPending: string[] = []): string {
  const parts: string[] = [];
  if (issues.length > 0) {
    const detail = issues.join(issueSeparator);
    parts.push(
      isEdgeDownMessage(detail)
        ? `The app is deployed and running, but its domains aren't being served: the edge on this ` +
            `server is down. Bring the edge back up, then ${retryPrefix}${detail}`
        : `Some domain updates could not be confirmed — the app is deployed and running. ` +
            `Existing routes may still be serving; review the errors and ${retryPrefix}${detail}`,
    );
  }
  // A certificate may be missing/invalid, or its check may have been interrupted.
  // Keep the per-host evidence without inferring a DNS failure or HTTPS outage.
  if (tlsPending.length > 0) {
    parts.push(
      `HTTPS could not be confirmed for ${tlsPending.length} domain${tlsPending.length === 1 ? "" : "s"} — ` +
        `review the certificate status and Verify from the Domains tab: ${tlsPending.join("; ")}`,
    );
  }
  return parts.join(" · ");
}

/** Retire only local proxy failures for this hostname. Preserve unrelated
 * warnings, including TLS failures and other hosts on the same deployment. */
export function withoutOriginRouteWarning(warning: string, hostname: string): string {
  const target = hostname.toLowerCase();
  return warning.split("\n").flatMap(line => {
    const retry = /^\[route-apply\] (?:fallback )?(?:registerRoute|removeRoute) (\S+) failed \(non-fatal\):/.exec(line);
    if (retry?.[1]?.toLowerCase() === target) return [];
    const sections = line.split(" · ").flatMap(section => {
      const index = section.indexOf(retryPrefix);
      if (index < 0) return [section];
      const start = index + retryPrefix.length;
      const detail = section.slice(start);
      // Older builds separated errors with "; ". Only split at a new
      // diagnostic label. A path belongs to the same origin as its root.
      const legacy = !detail.includes(issueSeparator);
      const issues = legacy ? detail.split(/; (?=[\w*.-]+(?:\/[^\s:]*)?: )/) : detail.split(issueSeparator);
      const keep = issues.filter(issue => {
        const host = /^([\w*.-]+)(?:\/[^\s:]*)?: /.exec(issue)?.[1];
        return host?.toLowerCase() !== target;
      });
      if (keep.length === issues.length) return [section];
      return keep.length ? [section.slice(0, start) + keep.join(legacy ? "; " : issueSeparator)] : [];
    });
    return sections.length ? [sections.join(" · ")] : [];
  }).join("\n");
}
