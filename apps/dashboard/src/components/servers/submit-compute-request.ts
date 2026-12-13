import { randomUUID } from "@/lib/random-uuid";
import type { ComputeDestinationCreateInput } from "@repo/contracts";

export async function submitComputeRequest<T>(
  scope: string,
  input: Omit<ComputeDestinationCreateInput, "requestId">,
  submit: (id: string) => Promise<T>,
) {
  const legacyKey = "openship:compute-request:" + scope;
  const fingerprint = JSON.stringify(input);
  const key = legacyKey + ":" + fingerprint;
  let id = sessionStorage.getItem(key);
  if (!id) {
    // Preserve a request sent by a tab running the previous dashboard.
    const legacy = sessionStorage.getItem(legacyKey);
    const previous: { fingerprint: string; id: string } | null = legacy ? JSON.parse(legacy) : null;
    id = previous?.fingerprint === fingerprint ? previous.id : randomUUID();
    if (typeof id !== "string" || !id) throw new Error("Invalid pending compute request");
    sessionStorage.setItem(key, id);
    if (previous?.fingerprint === fingerprint) sessionStorage.removeItem(legacyKey);
  }
  const result = await submit(id);
  sessionStorage.removeItem(key);
  return result;
}
