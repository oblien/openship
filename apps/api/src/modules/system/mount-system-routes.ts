import type { Hono } from "hono";
import { env } from "@repo/platform/engine/config/env";
import { serverPurchaseRoutes } from "./server-purchase.routes";
import { serverResourceRoutes } from "./server-resource.routes";
import { computeDestinationRoutes } from "./compute-destination.routes";
import { serverManagementRoutes } from "./server-management.routes";

const purchases = serverPurchaseRoutes();

/** Keep controller setup, filesystem access and SSH listeners out of the Cloud process. */
export async function mountSystemRoutes(app: Hono) {
  // Mount literal purchase endpoints before the /servers/:id resource.
  app.route("/api/system", purchases);
  app.route("/api/system", serverResourceRoutes);
  app.route("/api/system", computeDestinationRoutes);
  app.route("/api/system", serverManagementRoutes);
  if (!env.CLOUD_MODE) {
    const { systemRoutes } = await import("./system.routes");
    app.route("/api/system", systemRoutes);
  }
}
