# Project topology

`/projects/:id/topology` is the operational view of one project environment.
An environment is an existing project record; the project environment switcher
chooses the record. The canvas uses saved services, observed containers, public
routes, and shared project connections. `/scale` redirects to the project list.

## Existing systems used

| Topology action                                       | Existing implementation                                                                            |
| ----------------------------------------------------- | -------------------------------------------------------------------------------------------------- |
| Add a service                                         | `AddServiceModal`, the local/cloud image catalogs, and `servicesApi.create`                        |
| Configure a service                                   | `ServiceSettingsForm` and `servicesApi.update`                                                     |
| Start an added image service                          | `servicesApi.start`, as in the Services page                                                       |
| Start, stop, restart, logs, and environment variables | Existing per-service actions and routes                                                            |
| Change CPU and memory                                 | Project resource capacity rules; `advanced.resources` for a service or project production defaults |
| Apply configuration to a running workload             | Existing deployment refresh with the affected service IDs and retained images                      |
| Update from source                                    | Existing deployment trigger, progress, and history                                                 |
| Initial deployment                                    | Existing environment deployment setup                                                              |
| Scale an application across servers                   | Saved compute-cluster target, Kubernetes runtime, and existing configuration release pipeline      |
| Add a standalone or clustered database                | Shared database capability catalog, native operators, durable setup and SSE progress               |
| Connect a cluster database                            | Encrypted project environment variable followed by the existing deployment review                  |
| Back up or restore PostgreSQL                         | Existing S3 destinations and CloudNativePG archives; restore creates a separate database           |
| Clone a service to another server                     | `ProjectMigrationCard` with explicit `serviceNames`, then `ServerMigrationWizard`                  |
| Clone or move an environment                          | The same project migration flow and its existing cutover/rollback controls                         |

There is no second provisioning engine, deployment queue, or migration model.
The canvas does not call mutation APIs when a node is moved or selected.

The download button exports the full diagram as a PNG in the current theme.
It captures the rendered nodes, connections and labels, including those outside
the visible area. The export stays in the browser and preserves the current zoom
and saved layout. Check hostnames and service names before sharing the image.

Import discovery defaults to Cards and offers `TopologyCanvas`, projected from the scan by
`migration/discovery-model.ts`. Each Compose group is independent, keyed by
container identity. Connections show only detected startup dependencies, and
the canvas actions select services without connecting handles or calling project
configuration APIs. Discovery passes a null layout key so nothing is persisted.
Both views edit the same selection and use the shared OptionCard selection surface.
Compose and recovered Openship projects share this selector. Each expanded project
has its own canvas with service nodes only. Recovered services are read-only, and
the project header opens recovery in the sidebar through the existing re-import API.

## Scope and truthfulness

- One logical service is one overview node. Its runtime view shows observed
  container identity and provides a back button. Extra containers reported by
  the host are flagged for attention; they are not counted as managed replicas.
- A materialized application service or migrated stack does not also receive a
  synthetic main application node. An active deployment is a release record,
  not proof that a container is currently healthy.
- Public route edges come from the existing exposed-service/domain settings.
  Routing is presented as **OpenShip Edge**.
- Dragging between service handles edits only the source service's `dependsOn`.
  The edge is labeled **Starts after**. It does not provision a network or inject
  credentials. Duplicates, self-dependencies, and cycles are rejected.
- Shared project bindings currently apply to the whole target environment.
  They are drawn once from an environment node to the owning project's service,
  preserving `sourceServiceId` where present. Removing one uses the existing
  connection API and redeploys the environment to apply the variable change.
- A migration clone is an independent copy with its own data and deployments.
  It is not a synchronized application replica or a database replica. Moves
  apply to the whole environment because the existing project has one server.
- Self-hosted applications and workers use **Scale → Run across servers** to choose
  a ready cluster and set their **Instances** count. K3s manages placement and
  recovery. Web applications have a traffic distribution node; instance edges
  follow observed health and are distinct from editable public routes. Friendly
  server names appear first; pod/node identifiers remain in technical details.
- Ready cluster targets offer PostgreSQL and Redis as standalone or replicated
  databases. `@repo/core/cluster-database` defines supported production choices;
  the separate canvas planning catalog does not silently enable a template.
  Database operators own replication and failover. Each instance has a separate
  persistent disk and server; Redis Cluster requires six servers for three shards
  and their replicas. Known database engines do not receive application instance
  controls. Docker migration copies remain independent.
- Database connection edges represent saved environment bindings. Expanding a
  database shows actual instances. PostgreSQL edges use its observed primary;
  Redis members do not infer elected roles from StatefulSet names. Restoring an
  archive opens the new database's progress, with the original connection intact.
- PostgreSQL supports scheduled/manual S3 archives and restoration into a new
  database. Redis archive recovery and automatic Docker data import are not yet
  available. Local storage reserves capacity without imposing a quota; retained
  volumes remain visible and require explicit deletion or manual recovery.

## Review and apply

Configuration changes remain in memory until review. The review identifies the
affected service(s), source choice, and resource values. Image-only additions
use the existing independent service launch path; they do not redeploy the
parent application. Source changes use the deployment pipeline. An undeployed
environment saves configuration and continues to the existing setup wizard.

Cluster target changes use their existing compare-and-set API. **Review deployment**
saves the selected target and opens the common deployment review; its description
explains that cancelling review retains the saved target. Instance-count changes
use **Apply scaling** and open existing deployment progress. Both preserve action
locks and reconcile a lost response with one read, without automatic replay or
deployment. Source builds require image delivery; prebuilt releases reuse theirs.

The apply adapter re-reads saved services and resources before writing, rejecting
conflicting edits. It records each successful write and service launch so a
retry does not create another service or repeat a completed launch. Partial
saves stay visible; the UI does not pretend they were rolled back. Environment
refreshes explicitly request all enabled services, while a service refresh
keeps the supplied service IDs even if another service has dirty variables.

Navigation warns about pending edits, environment switching is disabled while
changes are pending, and deployment/migration activity blocks conflicting
actions. Runtime polling keeps host errors visible instead of converting an
unreachable host into zero running services. Canvas positions alone are saved
locally, keyed by project and view. Service configuration and secrets are never
stored with the layout.

## Public delivery

The canvas reads the active release through the project delivery operation. AWS reports the distribution, origin hostnames and cache behaviors. Each route label comes from a matching behavior. A private build bucket is only drawn when CloudFront actually routes requests to it. Direct Lambda releases have a single endpoint. Connected DNS accounts contribute a Cloudflare edge only for a matching proxied hostname or an applied tunnel. Refresh reads these resources again. A failed provider read appears on the canvas and can be retried.

ECS projects use the same delivery operation for both public and private resources.
Public paths run through the distribution and load balancer. The graph also shows
private Fargate tasks, scheduled and one-off tasks, storage and managed databases.
AWS nodes are read-only. The Services tab lists the saved plan, while the
Monitoring and Logs tabs read ECS usage and task output from CloudWatch.

## Verification

The tests cover real graph projection, connection scope, application identity,
dependency validation, service launch order, partial-save retries, explicit
migration selection, and deployment refresh scope.

```sh
bun run --cwd apps/dashboard test src/components/topology src/components/migration/service-scope.test.ts src/components/migration/project-migration-card.render.test.tsx src/components/scale/ScaleDetailsPanel.test.tsx src/lib/sidebar-nav.test.ts
bun run --cwd apps/dashboard lint
bun run --cwd apps/api test test/modules/deployments/build.service.test.ts
```

Browser checks should include a new service's automatically expanded settings,
the compact connection inspector, instance navigation, selected-service clone
scope, failed-apply retry, and the narrow-screen layout. Live migration and
deployment still require an actual connected server and configured project.
