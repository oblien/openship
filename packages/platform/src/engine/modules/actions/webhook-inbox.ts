import { randomUUID } from "node:crypto";
import { safeErrorMessage } from "@repo/core";
import type { ActionDelivery, createActionsRepo } from "@repo/db";
import { isPermanentQueueError, processPending, startLeaseRenewal } from "./queue";

type Repository = ReturnType<typeof createActionsRepo>;

/** GitHub does not automatically retry failed webhooks. A small durable inbox
 * owns delivery retries; accepted runs still use their own idempotent scheduler. */
export class ActionWebhookInbox {
  private readonly owner = `actions-delivery-${randomUUID()}`;
  constructor(
    private readonly ports: {
      repo: Repository;
      dispatch(delivery: ActionDelivery): Promise<void>;
      reportError(error: unknown, delivery: ActionDelivery): void;
    },
  ) {}

  async tick(now = new Date()): Promise<void> {
    const pending = await this.ports.repo.pendingDeliveries(now);
    await processPending(pending, (row) => this.deliver(row, now));
  }

  private async deliver(row: ActionDelivery, now: Date): Promise<void> {
    const { repo } = this.ports;
    const item = await repo.claimDelivery(row.organizationId, row.id, this.owner, now);
    if (!item) return;
    const lease = startLeaseRenewal(
      () => repo.renewDelivery(item.organizationId, item.id, this.owner),
      (error) => this.ports.reportError(error, item),
    );
    try {
      await this.ports.dispatch(item);
      if (!lease.lost) await repo.finishDelivery(item.organizationId, item.id, this.owner, null);
    } catch (error) {
      this.ports.reportError(error, item);
      const retry =
        !isPermanentQueueError(error) &&
        item.attempts < 10 &&
        Date.now() - item.createdAt.getTime() < 86_400_000;
      if (!lease.lost)
        await repo.finishDelivery(
          item.organizationId,
          item.id,
          this.owner,
          safeErrorMessage(error),
          retry
            ? new Date(Date.now() + Math.min(300_000, 5000 * 2 ** (item.attempts - 1)))
            : undefined,
        );
    } finally {
      await lease.stop();
    }
  }
}
