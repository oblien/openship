import { createHash } from "node:crypto";
import {
  GetSecretValueCommand,
  PutSecretValueCommand,
  type SecretsManagerClient,
} from "@aws-sdk/client-secrets-manager";
import type { AwsComposePlan, AwsComposeService } from "@repo/core";
import {
  credentialKey,
  endpointKey,
  id,
  output,
  ref,
  required,
  type Template,
} from "./infra-shared";

export const taskService = (s: AwsComposeService) =>
  ["fargate", "schedule", "job"].includes(s.target);
const bindingKey = (name: string) => "Runtime" + id(name);

// Keep existing bindings until project removal. A failed rolling update may
// still need the previous task definition and its exact secret version.
export function bindingTemplate(plan: AwsComposePlan, previous: Record<string, string>): Template {
  const keys = new Set(Object.keys(previous).filter((k) => /^Runtime[0-9a-f]{16}$/.test(k)));
  for (const service of plan.services)
    if (taskService(service) && service.secretKeys.length) keys.add(bindingKey(service.name));
  return {
    Resources: Object.fromEntries(
      [...keys].map((key) => [key, { Type: "AWS::SecretsManager::Secret", Properties: {} }]),
    ),
    Outputs: Object.fromEntries([...keys].map((key) => [key, output(ref(key))])),
  };
}

type Binding = {
  host: string;
  username?: string;
  password?: string;
  database?: string;
  target: string;
};
export function resolveDataConnections(vars: Record<string, string>, data: Map<string, Binding>) {
  const env = { ...vars };
  for (const [key, value] of Object.entries(vars)) {
    const parsed = value.includes("://") && URL.canParse(value) ? new URL(value) : null;
    const db = data.get(parsed?.hostname ?? value.split(":")[0]!);
    if (!db) continue;
    if (parsed) {
      if (!/^(?:postgres(?:ql)?|mysql|redis|rediss|valkey):$/.test(parsed.protocol)) continue;
      parsed.hostname = db.host;
      if (db.password) {
        parsed.username = db.username!;
        parsed.password = db.password;
        if (db.target === "valkey") parsed.protocol = "rediss:";
        if (db.target === "postgres" && !parsed.searchParams.has("sslmode"))
          parsed.searchParams.set("sslmode", "require");
        if (db.database && (!parsed.pathname || parsed.pathname === "/"))
          parsed.pathname = "/" + db.database;
      }
      env[key] = parsed.toString();
      continue;
    }
    // Only replace an explicit database host variable. Never reinterpret
    // arbitrary strings, or forward secrets to services with no reference.
    if (!key.endsWith("HOST") && !key.endsWith("HOSTNAME") && !key.endsWith("ADDR")) continue;
    if (!/^[a-z0-9_-]+(?::[0-9]+)?$/i.test(value)) continue;
    env[key] = db.host + value.slice(value.split(":")[0]!.length);
    if (!db.password) continue;
    const prefix = key.replace(/(HOSTNAME|HOST|ADDR)$/, "");
    for (const suffix of ["USER", "USERNAME"])
      if (Object.hasOwn(vars, prefix + suffix)) env[prefix + suffix] = db.username!;
    const passwordKey = Object.hasOwn(vars, prefix + "PASS")
      ? prefix + "PASS"
      : prefix + "PASSWORD";
    env[passwordKey] = db.password;
    if (db.target === "postgres" && prefix === "PG") env.PGSSLMODE ??= "require";
    if (db.target === "valkey") env[prefix + "TLS"] ??= "true";
  }
  return env;
}

export async function bindEnvironments(
  client: SecretsManagerClient,
  plan: AwsComposePlan,
  environments: Record<string, Record<string, string>>,
  foundation: Record<string, string>,
  bindings: Record<string, string>,
  deployment: string,
  signal: AbortSignal,
) {
  const data = new Map<string, Binding>();
  for (const service of plan.services.filter((s) => !taskService(s))) {
    const host = required(foundation, endpointKey(service.name));
    if (service.target === "existing") {
      data.set(service.name, { host, target: service.target });
      continue;
    }
    const result = await client.send(
      new GetSecretValueCommand({ SecretId: required(foundation, credentialKey(service.name)) }),
      { abortSignal: signal },
    );
    const secret = JSON.parse(result.SecretString ?? "{}");
    if (!secret.username || !secret.password)
      throw new Error("AWS did not return credentials for " + service.name);
    data.set(service.name, {
      host,
      username: secret.username,
      password: secret.password,
      target: service.target,
      database: service.database,
    });
  }
  const arns: Record<string, string> = {};
  for (const service of plan.services.filter(taskService)) {
    if (service.selected === false) {
      service.secretKeys = [];
      continue;
    }
    const env = resolveDataConnections(environments[service.name] ?? {}, data);
    service.secretKeys = Object.keys(env).sort();
    if (!service.secretKeys.length) continue;
    const SecretId = required(bindings, bindingKey(service.name));
    const body = JSON.stringify(env, service.secretKeys);
    if (Buffer.byteLength(body) > 65536)
      throw new Error(
        "The environment exceeds the AWS Secrets Manager size limit for " + service.name,
      );
    const token = createHash("sha256")
      .update(JSON.stringify([deployment, service.name]))
      .digest("hex");
    await client.send(
      new PutSecretValueCommand({ SecretId, SecretString: body, ClientRequestToken: token }),
      { abortSignal: signal },
    );
    service.secretVersion = token;
    arns[service.name] = SecretId;
  }
  return arns;
}
