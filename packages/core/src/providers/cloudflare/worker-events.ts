/** Only the reviewed subset of Wrangler configuration crosses the approval boundary. */
export interface WorkerConsumer {
  queue: string;
  max_batch_size?: number;
  max_batch_timeout?: number;
  max_retries?: number;
  max_concurrency?: number;
  retry_delay?: number;
}

export interface WorkerEvents {
  queues?: { producers?: { binding: string; queue: string }[]; consumers?: WorkerConsumer[] };
  triggers?: { crons: string[] };
  durable_objects?: { bindings: { name: string; class_name: string }[] };
  migrations?: { tag: string; new_sqlite_classes?: string[]; new_classes?: string[] }[];
  exports?: Record<string, { type: "durable-object"; storage: "sqlite" }>;
}

export interface WorkerEventApproval {
  config: WorkerEvents;
  queues: { source: string; id: string; name: string }[];
}

export const WORKER_EVENT_KEYS = [
  "queues",
  "durable_objects",
  "triggers",
  "migrations",
  "exports",
] as const;

export function queueNames(config: WorkerEvents) {
  return [
    ...new Set(
      [...(config.queues?.producers ?? []), ...(config.queues?.consumers ?? [])].map(
        (row) => row.queue,
      ),
    ),
  ];
}

// JSONB can reorder object keys. Preserve array order, including migration order.
export function eventIdentity(value: WorkerEvents | WorkerEventApproval | undefined) {
  return JSON.stringify(value, (_, entry) =>
    entry && typeof entry === "object" && !Array.isArray(entry)
      ? Object.fromEntries(
          Object.keys(entry)
            .sort()
            .map((key) => [key, entry[key]]),
        )
      : entry,
  );
}

export function declaredWorkerClasses(config: WorkerEvents) {
  return config.exports
    ? Object.keys(config.exports)
    : (config.migrations ?? []).flatMap((row) => [
        ...(row.new_sqlite_classes ?? []),
        ...(row.new_classes ?? []),
      ]);
}

export function validWorkerEvents(config: WorkerEvents) {
  const unique = (items: string[]) => items.length === new Set(items).size;
  const objects = config.durable_objects?.bindings ?? [];
  const migrations = config.migrations ?? [];
  const declared = declaredWorkerClasses(config);
  const classes = new Set(declared);
  if (
    (config.exports && config.migrations) ||
    !unique(migrations.map((row) => row.tag)) ||
    migrations.some((row) => !row.new_sqlite_classes && !row.new_classes) ||
    classes.size !== declared.length ||
    objects.some((row) => !classes.has(row.class_name))
  )
    return false;
  // Wrangler inherits class declarations, but each environment chooses
  // its own bindings. Unbound classes still own state and require approval.
  const producers = config.queues?.producers ?? [];
  const consumers = config.queues?.consumers ?? [];
  return (
    !!(declared.length || producers.length || consumers.length || config.triggers) &&
    (!config.queues || !!(producers.length || consumers.length)) &&
    unique([...objects.map((row) => row.name), ...producers.map((row) => row.binding)]) &&
    unique(consumers.map((row) => row.queue)) &&
    unique(config.triggers?.crons ?? [])
  );
}

export const EMPTY_WORKER_SCHEDULE: WorkerEventApproval = {
  config: { triggers: { crons: [] } },
  queues: [],
};

export function duplicateWorkerQueues(queues: WorkerEventApproval["queues"]) {
  return (
    new Set(queues.map((row) => row.id)).size !== queues.length ||
    new Set(queues.map((row) => row.name)).size !== queues.length
  );
}

export function validEventApproval({ config, queues }: WorkerEventApproval) {
  const names = queueNames(config);
  return (
    validWorkerEvents(config) &&
    names.length === queues.length &&
    !duplicateWorkerQueues(queues) &&
    names.every((name) => queues.some((row) => row.source === name))
  );
}
