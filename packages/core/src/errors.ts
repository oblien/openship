import { redactAuthentication } from "./redact-authentication";
import { redactUrlCredentials } from "./url-credentials";
/**
 * Shared error classes used across the monorepo.
 */

export class AppError extends Error {
  constructor(
    message: string,
    public statusCode: number = 500,
    public code?: string,
  ) {
    super(message);
    this.name = "AppError";
  }
}

/** Provider errors use status, while application errors use statusCode. */
export function httpErrorStatus(error: unknown): number {
  if (!error || typeof error !== "object") return 0;
  const { status, statusCode } = error as { status?: unknown; statusCode?: unknown };
  const value = status ?? statusCode;
  return typeof value === "number" || typeof value === "string" ? Number(value) : 0;
}

export class NotFoundError extends AppError {
  constructor(resource: string, id?: string) {
    super(id ? `${resource} '${id}' not found` : `${resource} not found`, 404, "NOT_FOUND");
    this.name = "NotFoundError";
  }
}

export class UnauthorizedError extends AppError {
  constructor(message = "Unauthorized") {
    super(message, 401, "UNAUTHORIZED");
    this.name = "UnauthorizedError";
  }
}

export class ForbiddenError extends AppError {
  constructor(message = "Forbidden") {
    super(message, 403, "FORBIDDEN");
    this.name = "ForbiddenError";
  }
}

export class ValidationError extends AppError {
  constructor(message: string, public details?: Record<string, string[]>) {
    super(message, 400, "VALIDATION_ERROR");
    this.name = "ValidationError";
  }
}

export class ConflictError extends AppError {
  constructor(message: string) {
    super(message, 409, "CONFLICT");
    this.name = "ConflictError";
  }
}

/**
 * The host that runs this resource could not be reached — SSH refused our key,
 * the box is down, or the host channel isn't there.
 *
 * 503, deliberately, and NOT the 400 these paths used to return: the request was
 * valid and the infrastructure wasn't, so a client error misdirects the operator
 * to their own input. The message carries the underlying transport reason (which
 * already names the target and what to check), and the code lets the dashboard
 * branch on the class of failure rather than on copy.
 */
export class HostUnreachableError extends AppError {
  constructor(message: string) {
    super(message, 503, "HOST_UNREACHABLE");
    this.name = "HostUnreachableError";
  }
}

/**
 * Deployment-specific error with a machine-readable code.
 *
 * Codes:
 *   PORT_IN_USE - target port is occupied by another process
 *   FOREIGN_COMPOSE_STACK - an unowned same-project Compose stack exists on the target
 *   SERVICE_CONTAINER_CONFLICT - more than one live container matches an active service
 */
export class DeployError extends AppError {
  constructor(
    message: string,
    code: string,
    public details?: Record<string, unknown>,
  ) {
    super(message, 500, code);
    this.name = "DeployError";
  }
}

/**
 * Extract a safe string description from an unknown caught value.
 *
 * Why: ssh2, the AWS SDK, and other libraries attach credentials and
 * full request/response objects to their Error subclasses. Passing
 * those Error objects to `console.error` logs the entire object graph
 * — including private keys, signed headers, and bucket configs — into
 * log aggregators (Datadog, Loki, sometimes shared with vendors).
 *
 * `err.message` strips the structured fields and keeps only the
 * human-readable string. Non-Error values fall through to `String()`
 * so we never throw inside a catch block.
 *
 * Bound to 2000 chars so a deeply nested message can't bloat log
 * entries.
 */
export function safeErrorMessage(err: unknown): string {
  // Also strip URL userinfo / bare GitHub tokens: a failed clone's message can
  // quote the credentialed clone URL, and this is the logging/persisting path.
  const message = err instanceof Error ? err.message : String(err);
  // Drizzle includes SQL and parameter values in the message itself.
  if (/\bfailed query\s*:/i.test(message)) return "A database operation failed. Please retry.";
  return redactAuthentication(redactUrlCredentials(message).slice(0, 16_384)).slice(0, 2000);
}
