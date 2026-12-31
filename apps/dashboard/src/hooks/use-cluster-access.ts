"use client";
import { useCallback } from "react";
import { usePlatform } from "@/context/PlatformContext";
import { privateNetworksApi } from "@/lib/api/private-networks";
import { useScopedResource } from "./use-scoped-resource";
const localInventory = async () => null;

/** The hosted API supplies the actual tenant host allowlist. Local installations manage their own inventory. */
export function useClusterAccess(serverId?: string) {
  const { selfHosted, deployMode } = usePlatform();
  const local = deployMode === "desktop" || (selfHosted && deployMode !== "cloud");
  const { data: capabilities } = useScopedResource(
    local ? localInventory : privateNetworksApi.capabilities,
  );
  const loadCapabilities = useCallback(
    () => (capabilities ? Promise.resolve(capabilities) : privateNetworksApi.capabilities()),
    [capabilities],
  );
  const isEligible = (id?: string) =>
    local ||
    !!(
      capabilities?.available &&
      capabilities.serverIds?.length &&
      (!id || capabilities.serverIds.includes(id))
    );
  return { eligible: isEligible(serverId), isEligible, loadCapabilities };
}
