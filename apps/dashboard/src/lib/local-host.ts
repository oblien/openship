import { isLoopbackAuthority } from "@repo/core";

function enabled(value: string | undefined) {
  return value === "true" || value === "1";
}

/** Check the original browser authority before the proxy replaces Host. */
export function acceptsDashboardHost(headers: Headers): boolean {
  const localOnly = process.env.DEPLOY_MODE === "desktop" || (
    enabled(process.env.OPENSHIP_ALLOW_ZERO_AUTH) &&
    !enabled(process.env.OPENSHIP_REQUIRE_AUTH) &&
    !process.env.OPENSHIP_PUBLIC_URL &&
    !enabled(process.env.CLOUD_MODE)
  );
  return !localOnly || isLoopbackAuthority(headers.get("host"));
}
