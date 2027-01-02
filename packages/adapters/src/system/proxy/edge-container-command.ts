import { parseEdgeListeners, type EdgeListeners } from "../../infra/edge-listeners";
import { DEFAULT_CONTAINER_LOG_ARGS } from "../../container-logging";
import { EDGE_CONTAINER_MOUNTS } from "../../infra/openresty-lua";
import { sq } from "../local-shell";
import { OPENSHIP_LABEL } from "../port-owner";

const EDGE_LISTENER_LABEL = "io.openship.edge.listeners";

/** Compose cannot populate a Docker label from a file on the host. Only accept
 * that first unlabeled binding after the edge recorded a matching active file.
 * All subsequent installer-managed replacements carry the exact label. */
export function edgeListenerBinding(
  listeners?: EdgeListeners,
  previousLabels?: Readonly<Record<string, string>>,
): string | undefined {
  const binding = listeners && `${listeners.http} ${listeners.https}`;
  if (binding) parseEdgeListeners(binding);
  const composeBootstrap = listeners?.active && previousLabels?.["com.docker.compose.service"] === "edge" &&
    previousLabels[EDGE_LISTENER_LABEL] === undefined;
  if (previousLabels && previousLabels[EDGE_LISTENER_LABEL] !== binding && !composeBootstrap)
    throw new Error("Edge listener settings changed. Restore the original configuration before repair.");
  return binding;
}

export type EdgeContainerMount = Readonly<{ host: string; container: string }>;

/** Shared Docker arguments for fresh installs and staged replacements. */
export function buildEdgeRunCommand(
  container: string,
  image: string,
  edgeMounts: readonly EdgeContainerMount[] = EDGE_CONTAINER_MOUNTS,
  previousLabels?: Readonly<Record<string, string>>,
  action: "run" | "create" = "run",
  listeners?: EdgeListeners,
): string {
  const binding = edgeListenerBinding(listeners, previousLabels);
  const identityLabels = previousLabels ?? {};
  const mounts = edgeMounts
    .map(
      // `:z` relabels for SELinux-enforcing hosts; a no-op elsewhere.
      (m) => `-v ${sq(`${m.host}:${m.container}:z`)}`,
    )
    .join(" ");
  return [
    action === "run" ? "docker run -d" : "docker create",
    `--name ${sq(container)}`,
    "--network host",
    "--restart unless-stopped",
    ...DEFAULT_CONTAINER_LOG_ARGS,
    ...[
      OPENSHIP_LABEL.project,
      OPENSHIP_LABEL.deployment,
      OPENSHIP_LABEL.service,
      OPENSHIP_LABEL.role,
      "com.docker.compose.project",
      "com.docker.compose.service",
      "com.docker.compose.container-number",
    ]
      .filter((key) => Object.hasOwn(identityLabels, key))
      .map((key) => `--label ${sq(`${key}=${identityLabels[key]}`)}`),
    ...(binding ? [`--label ${sq(`${EDGE_LISTENER_LABEL}=${binding}`)}`] : []),
    mounts,
    sq(image),
    ...(binding ? ["openship-bind", sq(binding)] : []),
  ].join(" ");
}
