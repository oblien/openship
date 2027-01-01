/**
 * Lean entrypoint for what the CLI asks of the machine it runs on.
 *
 * The CLI bundles workspace packages inline (see apps/cli/tsup.config.ts), so importing
 * the `@repo/adapters` barrel puts every runtime and cloud provider, with their SDKs, in
 * the published bundle and loads them on every command. Same rule as the
 * `@repo/adapters/proxy` subpath: re-export only names whose graph is free of those.
 */
export { LocalExecutor } from "./system/local-executor";
export { envOps, type EnvOps, type Op } from "./system/environment-ops";
export { resolveLocalEnvironmentSync } from "./system/environment-local";
export { systemCatalog } from "./system/catalog";
export { recordComponentImage } from "./system/component-image-retention";
export { invalidateEdgeContainer } from "./system/proxy/detect";
export { EDGE_CONTAINER_MOUNTS, EDGE_HOST_STATE_DIR } from "./infra/openresty-lua";
export {
  DEFAULT_DOCKER_SOCKET_PATH,
  resolveLocalDockerSocketPath,
} from "./runtime/docker-transport";
export { probeListeningPortOwners } from "./runtime/port-conflict";
