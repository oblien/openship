import { AppError, DOMAIN_VERIFY_CONCURRENCY, tryWithKeyedMutex } from "@repo/core";
import { withAdvisoryLock } from "@repo/db";

// The local mutex covers embedded databases and avoids extra checkouts for
// duplicate clicks. On PostgreSQL both keys share one pooled session.
function tryCheck<T>(key: string, run: () => Promise<T>) {
  return tryWithKeyedMutex(key, () => withAdvisoryLock<T | undefined>(key, run, () => undefined));
}

export async function withDomainVerification<T>(
  userId: string,
  domainId: string,
  work: () => Promise<T>,
): Promise<T> {
  const result = await tryCheck(`domain:verify:${domainId}`, async () => {
    const run = async () => ({ value: await work() });
    // The automatic sweep has no user. It competes for the same domain lock.
    if (!userId) return run();
    for (let slot = 0; slot < DOMAIN_VERIFY_CONCURRENCY; slot++) {
      const completed = await tryCheck(`domain:verify-user:${userId}:${slot}`, run);
      if (completed) return completed;
    }
    throw new AppError(
      `Up to ${DOMAIN_VERIFY_CONCURRENCY} domain checks can run at once. Wait for one to finish.`,
      429, "DOMAIN_VERIFICATION_LIMIT",
    );
  });
  if (!result)
    throw new AppError("This domain is already being checked. Try again shortly.", 409, "DOMAIN_VERIFICATION_BUSY");
  return result.value;
}
