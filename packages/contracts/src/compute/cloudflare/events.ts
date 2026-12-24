import { Type } from "@sinclair/typebox";

const strict = { additionalProperties: false };
const entries = { minItems: 1, maxItems: 100 };
const identifier = Type.String({ pattern: "^[A-Za-z_$][A-Za-z0-9_$]{0,127}$" });
const queue = Type.String({ pattern: "^[A-Za-z0-9_-]{1,63}$" });
const integer = (minimum: number, maximum: number) =>
  Type.Optional(Type.Integer({ minimum, maximum }));
const classes = Type.Optional(Type.Array(identifier, entries));
export const WorkerEventsSchema = Type.Object(
  {
    queues: Type.Optional(
      Type.Object(
        {
          producers: Type.Optional(
            Type.Array(Type.Object({ binding: identifier, queue }, strict), entries),
          ),
          consumers: Type.Optional(
            Type.Array(
              Type.Object(
                {
                  queue,
                  max_batch_size: integer(1, 100),
                  max_batch_timeout: integer(0, 60),
                  max_retries: integer(0, 100),
                  max_concurrency: integer(1, 250),
                  retry_delay: integer(0, 43200),
                },
                strict,
              ),
              entries,
            ),
          ),
        },
        strict,
      ),
    ),
    triggers: Type.Optional(
      Type.Object(
        {
          crons: Type.Array(
            Type.String({ pattern: "^[A-Za-z0-9*,#/-]+( [A-Za-z0-9*,#/-]+){4}$", maxLength: 256 }),
            { maxItems: 250 },
          ),
        },
        strict,
      ),
    ),
    durable_objects: Type.Optional(
      Type.Object(
        {
          bindings: Type.Array(
            Type.Object({ name: identifier, class_name: identifier }, strict),
            entries,
          ),
        },
        strict,
      ),
    ),
    migrations: Type.Optional(
      Type.Array(
        Type.Object(
          {
            tag: Type.String({ pattern: "^[A-Za-z0-9_.-]{1,128}$" }),
            new_sqlite_classes: classes,
            new_classes: classes,
          },
          strict,
        ),
        entries,
      ),
    ),
    exports: Type.Optional(
      Type.Record(
        identifier,
        Type.Object(
          {
            type: Type.Literal("durable-object"),
            storage: Type.Literal("sqlite"),
          },
          strict,
        ),
        { ...strict, minProperties: 1, maxProperties: 100 },
      ),
    ),
  },
  strict,
);

export const WorkerEventApprovalSchema = Type.Object(
  {
    config: WorkerEventsSchema,
    queues: Type.Array(
      Type.Object(
        {
          source: queue,
          name: queue,
          id: Type.String({ pattern: "^[a-f0-9]{32}$" }),
        },
        strict,
      ),
      { maxItems: 200 },
    ),
  },
  strict,
);
