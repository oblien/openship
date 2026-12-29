import { repos } from "@repo/db";
import { connectedOblienVm } from "../../lib/connected-oblien-vm";
import { assertServerExecution } from "./server-access";
import { AppError } from "@repo/core";
import type { ServerDependencies } from "../../../servers";
import type { FirewallReadState } from "@repo/adapters";

type Ports = { start: number; end: number };
function portRules(ports: number[], ranges: Ports[] = [], all = false) {
  const sorted = [
    ...ports.filter((port) => port > 0).map((port) => ({ start: port, end: port })),
    ...ranges,
  ].sort((a, b) => a.start - b.start);
  const merged: Ports[] = [];
  for (const rule of sorted) {
    const last = merged.at(-1);
    if (last && last.end + 1 >= rule.start) last.end = Math.max(last.end, rule.end);
    else merged.push({ ...rule });
  }
  return { all, ranges: merged };
}

export function presentFirewall(state: FirewallReadState) {
  const internal = portRules(
    state.private_ports,
    state.private_port_ranges,
    state.private_ports.includes(-2),
  );
  const separated = state.edge_separated === true;
  return {
    revision: state.revision,
    edgeSeparated: separated,
    private: internal,
    edge: separated ? portRules([], state.edge_port_ranges) : internal,
    publicTcp: portRules(
      state.public_tcp_ports,
      state.public_tcp_port_ranges,
      state.public_tcp_allow_all,
    ),
  };
}

export const serverFirewall: Pick<ServerDependencies["resources"], "getFirewall"> = {
  async getFirewall(ctx, id) {
    const server = await repos.server.getInOrganization(id, ctx.organizationId);
    if (!server) throw new AppError("Server not found.", 404, "NOT_FOUND");
    if (!server.oblienCredentialId || !server.oblienVmId || server.workspaceId)
      throw new AppError(
        "This provider has no connected VM firewall.",
        409,
        "CAPABILITY_UNAVAILABLE",
      );
    await assertServerExecution(server);
    const connection = await connectedOblienVm(
      ctx.organizationId,
      server.oblienCredentialId,
      server.oblienVmId,
    );
    try {
      const state = await connection.workspace().network.getFirewall();
      return presentFirewall(state);
    } catch (error) {
      if (
        typeof error === "object" &&
        error &&
        "status" in error &&
        error.status === 403 &&
        "code" in error &&
        error.code === "permission_denied"
      )
        throw new AppError(
          "Reconnect this VM with permission to view its firewall.",
          403,
          "FIREWALL_CONSENT_REQUIRED",
        );
      throw error;
    } finally {
      await connection.dispose();
    }
  },
};
