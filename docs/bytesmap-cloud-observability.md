# OpenShip Cloud operational telemetry in BytesMap

The Cloud API uses `bytesmap/events/server` for traces, operational logs and
error metadata. The BytesMap SDK owns OpenTelemetry and delivery. OpenShip
keeps the detailed error in its existing diagnostic store and exports a small
set of fields once per accepted backend observation. Spans carry timing,
status and correlation. A collector outage cannot change an API result,
retry a deployment or grant access to an organization.

HTTP server spans count completed requests as failures only for 5xx responses. Handled errors and failed lifecycle events retain their diagnostic logs
without marking successful or rejected (4xx) requests as server failures. Failed
child operations and background jobs keep their own error status.

## Configuration

Use Node 22.15 or newer and a BytesMap Events destination with OTLP ingestion
and trace lookup. The current integration test uses storage schema 3. Before
enabling export, send a synthetic span and correlated log through the public
ingestion origin. Check both `POST /v1/traces` and `POST /v1/logs`, then open
that trace ID in BytesMap and verify both records. Older images can serve
`/health` and native events while returning 404 for OTLP or trace lookup.
Ask the destination operator to verify the running image and routes before
enabling export on the API.

Configure only the hosted API service.

```dotenv
OPENSHIP_TARGET=cloud-saas
CLOUD_MODE=true
DEPLOY_MODE=cloud
OPENSHIP_BYTESMAP_ENABLED=true
OPENSHIP_BYTESMAP_ENDPOINT=https://YOUR_MANAGED_INGESTION_ORIGIN
OPENSHIP_BYTESMAP_DATASET=YOUR_DATASET_UUID
OPENSHIP_BYTESMAP_TOKEN=YOUR_DATASET_SERVER_SENDING_KEY
OPENSHIP_BYTESMAP_SAMPLE_RATE=1
OPENSHIP_BYTESMAP_POLL_MODE=compact
OPENSHIP_BYTESMAP_ENVIRONMENT=production
```

Use the HTTPS ingestion origin alone. The SDK adds each signal path and the
`dataset` query parameter. Restrict the server sending key to the chosen dataset.
Keep the key in the API secret store. Never use an account administration token
for ingestion or place server credentials in browser configuration.

Export is off by default. The API starts the exporter only when all four
settings below match and the HTTPS origin, dataset and server key are valid.

| Setting | Required value |
| --- | --- |
| `OPENSHIP_TARGET` | `cloud-saas` |
| `CLOUD_MODE` | `true` |
| `DEPLOY_MODE` | `cloud` |
| `OPENSHIP_BYTESMAP_ENABLED` | `true` |

Desktop, self-hosted Docker and bare installations, and the `local-saas`
development server skip exporter startup, even with working credentials.
Connecting a local installation to Cloud through `OPENSHIP_CLOUD_TARGET`
does not enable export. `OPENSHIP_BYTESMAP_ENVIRONMENT` labels exported
records and cannot enable collection. The runtime checks these conditions
before loading the SDK or starting a heartbeat.

Keep the credentials in the hosted API's deployment environment. For isolated
testing, the interoperability fixture launches a disposable `cloud-saas` API
with a loopback receiver and temporary credentials. See Verification below.

## Collected signals

| Boundary | Data |
| --- | --- |
| HTTP | Registered route, method, status, duration, request reference and W3C trace correlation |
| Platform operations | Operation spans across HTTP, MCP, SDK calls and streamed iteration |
| Deployments and jobs | Execution and attempt metadata, outcomes and parent traces when available |
| Oblien | Provider and billing client spans with status and trace propagation |
| Errors | Backend category, severity, structured codes, error and observation references, trace, span and request IDs |
| Audit facts | Event type and resource type after a successful audit write |
| Process | Start, stop and minute heartbeats with uptime, RSS, heap, CPU, event-loop p95 and failed exports per process |

Use `observation_id` for a single error observation. Multiple observations
can share an `error_id`. The operator can look up the detailed error in OpenShip.
The exporter omits workspace, user, project, deployment, server and resource IDs,
audit IDs and payloads, error messages, stacks, causes and untrusted client
reports. Browser error intake retains its existing Cloud authentication,
validation, rate limits and storage. The public website's browser capture
uses separate credentials and only loads on the official HTTPS origins in
production.

## Dataset and dashboard setup

Create a dedicated Events dataset in an existing BytesMap Cloud storage
connection. This does not require buying or provisioning another destination.
Keep it in an internal operator workspace: this dataset contains operational
observations across OpenShip customers, so its dataset/dashboard permissions
must remain restricted to the intended platform operators.
The complete field list is available with:

```sh
bun scripts/setup-bytesmap-observability.ts --schema
```

The operator setup helper can add missing dimensions to that existing dataset
and publish a dashboard. It refuses conflicting types and the dataset's
64-dimension limit. Supply a private configuration file:

```json
{
  "apiUrl": "https://YOUR_BYTESMAP_ACCOUNT_API",
  "organizationId": "YOUR_BYTESMAP_ORGANIZATION_ID",
  "datasetId": "YOUR_DATASET_UUID",
  "manifestPath": "/PRIVATE_DIRECTORY/openship-bytesmap.json"
}
```

Use an operator account API token with dataset/query/view/dashboard permissions,
held in a private JSON file with a `token` property. Preview first:

```sh
BYTESMAP_API_TOKEN_FILE=/PRIVATE_DIRECTORY/operator-token.json \
  bun scripts/setup-bytesmap-observability.ts /PRIVATE_DIRECTORY/config.json
```

Add `--apply` after reviewing the field additions and four planned panels. The
helper journals created IDs to the private manifest for resumable setup. Retain
that manifest; deleting it and applying again creates another dashboard. A
process interruption between an API creation and its receipt can leave an
orphaned resource, so review the library before repeating an interrupted step.
The helper does not purchase storage, deploy services, create ingestion keys or
enable alerts. Create the dataset sending key through BytesMap's Access UI and
put it in the Cloud API environment above.

The dashboard uses the existing scoped ClickHouse source for:

- API operation counts, failures and p95/p99 latency over one hour.
- Operational outcome counts over 24 hours, including deployment and audit facts.
- Recent backend error categories and codes with request and trace references.
- Recently observed process instances and heartbeat/runtime measurements.

Use Events → Traces to open a trace's waterfall and related error logs. Filter by
`request_id`, `observation_id` or `error_id` when investigating a
support reference. Heartbeat rows expose `last_seen`; they are observations,
not an authoritative inventory or proof of high availability. CPU percentages
can exceed 100 on multithreaded processes. Periodic runtime measurements use
OTLP log records; this integration does not require an OTLP metrics receiver.

## Delivery, sampling and operations

BytesMap owns OpenTelemetry batching, context and protocol encoding, using its
shared event-delivery transport. It cooperates with an existing OpenTelemetry
context manager and installs one only when needed. OpenShip configures a 16 MiB
transport buffer, 256 records per signal queue, batches of at most 96 records,
a 1.5-second request deadline, one delivery attempt and a single 2-second shutdown budget.
OpenShip uses asynchronous level-1 gzip for serialized batches of at least
4,096 characters. The ingestion origin must forward Content-Encoding to the
BytesMap receiver. The SDK still enforces the original uncompressed byte limits.
The SDK bounds exported attributes. Export failures emit a rate-limited local
warning without recursively capturing exporter errors.

Requests enqueue telemetry without awaiting delivery. Graceful shutdown flushes
the existing reporter and the telemetry providers within a bounded budget.
Queues are in memory: saturation, process termination, transport failures and
shutdown deadlines can lose external telemetry. Existing Cloud error storage
and the audit log remain available under their original delivery contracts.
Heartbeat export-failure counts reset on restart and count failed export
attempts, not every record dropped from an SDK buffer.

### Recurring control-plane reads

Before rollout, use the existing setup manifest to preview and add the seven
numeric poll dimensions. The setup command preserves the current dashboards.
The default `compact` policy covers only direct worker GETs to `oblien.request`
and `oblien.billing` inside a sampled job-runner span. HTTP requests, backups,
deployment operations, parent jobs and writes keep their existing trace policy.
For each job and operation, the first four reads and every 128th keep a span.
Other reads still propagate W3C context with recording off. An omitted read that
fails or takes at least one second emits a correlated `openship.poll.failed` or
`openship.poll.slow` warning. Existing error observations remain independent.

Two in-memory counters (one per operation) emit `openship.poll.window` log
records at each heartbeat (60 seconds), explicit flush or shutdown when there
have been completions. A completion belongs to the window in which it finishes.
Each record includes all eligible reads, including those retained in detail.
Use the following query with the dataset's own table name. Adding spans or
warning records to these counts would double-count calls.

```sql
SELECT operation, sum(poll_count) AS calls, sum(poll_errors) AS errors,
       sum(poll_slow) AS slow, sum(poll_detailed) AS detailed,
       sum(poll_total_ms) / sum(poll_count) AS mean_ms, max(poll_max_ms) AS worst_ms
FROM bytesmap_events.YOUR_OPERATIONS_TABLE
WHERE type = 'log' AND event_name = 'openship.poll.window'
  AND timestamp >= now() - INTERVAL 24 HOUR
GROUP BY operation LIMIT 2
```

Set `OPENSHIP_BYTESMAP_POLL_MODE=full` and restart to restore detailed poll
traces and stop generating windows. Use this mode for tail sampling or exact
per-read percentiles. Unflushed counters can be lost on a crash. Check exporter
health and keep root sampling at 100% when using the totals.

Root sampling defaults to 100%. Outside compact polling, children inherit it.
Reduce `OPENSHIP_BYTESMAP_SAMPLE_RATE` only with an understood workload and
sampling policy. Error and operational logs remain unsampled, so a log can refer
to a trace that was not retained. Counts and percentiles over spans describe
retained spans, not an unsampled traffic or availability SLO. A separate
OpenTelemetry Collector can provide deployment-specific persistent queues and
tail sampling. When using tail sampling, retain all eligible spans upstream.

For initial alert workflows, consider sustained server errors, failed deployments
or backups, slow retained traces and missing heartbeats for expected instances.
Review the query, recipients and schedule in BytesMap before enabling a workflow.
The billing ledger and security audit retain their existing responsibilities.

The former hosted product-analytics exporter, browser event intake and email-client
analytics SDK have been removed. Upgrade migration 0225 deletes only the retired
product-event outbox, checkout-correlation mirror and subscription snapshot tables;
their delivery schedule is removed during startup. Authoritative billing and audit
records are retained. Earlier migration files remain in place for upgrade continuity.

## Verification

The API unit suite imports the installed BytesMap SDK and sends real OTLP JSON
to a capture receiver. It covers concurrent tenant isolation, parent/span correlation,
registered-route privacy, redaction, stream completion, returned failures,
sampling and collector refusal. Existing diagnostic, job, provider and billing
tests exercise the shared touched boundaries.

An optional cross-repository fixture verifies the actual Node Cloud bootstrap
through HTTPS into BytesMap's Go receiver, durable NATS, ClickHouse and published
dashboard panels. It requires a current BytesMap checkout and a disposable
NATS/ClickHouse fixture with matching alternate ports:

```sh
BYTESMAP_SOURCE_DIRECTORY=/PATH/TO/bytesmap \
BYTESMAP_EVENTS_TEST_PORT_OFFSET=3000 \
  bun --no-env-file scripts/test-bytesmap-interop.ts
```

The fixture creates temporary metadata, dataset credentials, a loopback-only
TLS proxy and owned Go/Node processes. A 40-request synthetic deployment workload
uses the existing audit writer against an isolated in-memory database and the
existing operation/HTTP error boundaries. It checks 36 audit outcomes without
audit IDs, 8 observations of 4 failures, 80 request spans and 3 process records.
It also checks gzip transport and an 80-read job with one consumer, four retained
client spans and one queryable worker summary, for 133 total records. It
verifies correlation and all four published panels, builds the packaged Node
server, signs in a fixture user through Better Auth and exercises authenticated
project reads, missing projects, validation failures and browser exception
intake. Sixteen concurrent requests check authorization and platform spans.
Each backend observation must be exported exactly once. The browser exception
must be stored only in OpenShip. The test also starts eight excluded configurations with
valid collector credentials and verifies zero exporter startups, zero requests
to the receiver and zero stored events before exercising the hosted API.

It writes `apps/api/test-results/bytesmap-interop.json` with the installed SDK
version and removes its temporary resources. It never deploys a workload, uses
a developer account, or changes production configuration.
