import { env } from "../../config/env";

export function staticPublisherConfigured() {
  return env.CLOUD_MODE && !!env.OBLIEN_CLIENT_ID && !!env.OBLIEN_CLIENT_SECRET;
}

/** Disabling new uploads still permits cleanup of existing sites. */
export function staticUploadsEnabled() {
  return env.OPENSHIP_STATIC_UPLOADS_ENABLED && staticPublisherConfigured();
}
