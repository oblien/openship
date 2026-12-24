import { Type, type Static } from "@sinclair/typebox";

export const DeliveryTopologySchema = Type.Object({
  nodes: Type.Array(
    Type.Object({
      id: Type.String(),
      name: Type.String(),
      description: Type.String(),
      service: Type.Union([
        Type.Literal("aws"),
        Type.Literal("ec2"),
        Type.Literal("cloudfront"),
        Type.Literal("alb"),
        Type.Literal("ecs"),
        Type.Literal("rds"),
        Type.Literal("elasticache"),
        Type.Literal("efs"),
        Type.Literal("eventbridge"),
        Type.Literal("external"),
        Type.Literal("lambda"),
        Type.Literal("s3"),
        Type.Literal("cloudflare"),
        Type.Literal("worker"),
        Type.Literal("origin"),
      ]),
      state: Type.Union([
        Type.Literal("configured"),
        Type.Literal("disabled"),
        Type.Literal("restricted"),
        Type.Literal("failed"),
        Type.Literal("pending"),
      ]),
      column: Type.Integer(),
    }),
  ),
  routes: Type.Array(
    Type.Object({
      source: Type.String(),
      target: Type.String(),
      label: Type.String(),
      kind: Type.Optional(Type.Literal("binding")),
    }),
  ),
  warnings: Type.Array(Type.String()),
});
export type DeliveryTopology = Static<typeof DeliveryTopologySchema>;
