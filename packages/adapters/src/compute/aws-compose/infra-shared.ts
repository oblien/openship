import { createHash } from "node:crypto";

export type Resource = {
  Type: string;
  Properties: Record<string, unknown>;
  DependsOn?: string | string[];
  DeletionPolicy?: string;
  UpdateReplacePolicy?: string;
};
export type Template = {
  Resources: Record<string, Resource>;
  Outputs: Record<string, { Value: unknown }>;
};
export const ref = (Ref: string) => ({ Ref });
export const attr = (id: string, key: string) => ({ "Fn::GetAtt": [id, key] });
export const sub = (value: string) => ({ "Fn::Sub": value });
export const output = (Value: unknown) => ({ Value });

// Logical IDs cannot contain punctuation. Hashing the original name keeps a-b
// distinct from a_b and independent of the order in the Compose file.
export const id = (name: string) => createHash("sha256").update(name).digest("hex").slice(0, 16);
export const endpointKey = (name: string) => "Endpoint" + id(name);
export const credentialKey = (name: string) => "Credential" + id(name);
export const volumeKey = (name: string) => "Volume" + id(name);
export const taskKey = (name: string) => "Task" + id(name);
export const serviceKey = (name: string) => "Service" + id(name);
export const replicasKey = (name: string) => "Replicas" + id(name);
export const scheduleKey = (name: string) => "Schedule" + id(name);

export function required(outputs: Record<string, string>, key: string) {
  if (!Object.hasOwn(outputs, key) || !outputs[key])
    throw new Error(`Missing AWS Compose stack output ${key}.`);
  return outputs[key];
}

// A command or health check from an untrusted repository must never be
// interpreted as a Secrets Manager or SSM lookup by CloudFormation.
export function rejectDynamicReferences(input: unknown) {
  if (/\{\{resolve:/i.test(JSON.stringify(input)))
    throw new Error("CloudFormation dynamic references are not allowed in Compose settings.");
}
