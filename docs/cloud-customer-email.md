# Cloud customer emails

OpenShip Cloud sends four independent transactional messages:

| Trigger                                                        | Message                                                                                                 | Sender                                                                            |
| -------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------- |
| A new signup verifies its email                                | Personal welcome, workspace link, and an invitation to reply or open a support ticket                   | `support@openship.io` |
| A server subscription, standalone mail subscription, or managed-service purchase is confirmed | Purchase welcome, setup link, and an invitation to reply or open a support ticket | `support@openship.io` |
| A payment or renewal is confirmed                              | Separate invoice/receipt notice with the amount, payment reference, and scoped billing link             | `noreply@openship.io`                        |
| Subscription cancellation is confirmed                         | Cancellation confirmation, scheduled end date when applicable, and an invitation to reply with feedback | `noreply@openship.io` (replies go to Support) |

The billing provider remains the invoice issuer. OpenShip does not create a second
tax invoice or invent invoice numbers. The email links to Payments & invoices,
where the customer can open the provider's billing portal and download the official
invoice or receipt. Stable application links avoid emailing expiring portal sessions.
For Shared mailboxes, Dedicated mail servers, and Sending API subscriptions,
the link opens billing for the purchased mail plan. Each dedicated server has
its own billing page. Compute-included email is covered by the compute invoice.
Prepaid recipient packs and Actions funding have their own reconciliation paths.

## Delivery and ownership

- Signup mail is saved in the account bootstrap transaction. Unverified signups
  remain queued without delivery attempts until the address is verified. OAuth
  signups with a verified address use the same path. Desktop identities and local
  mirrors do not enqueue welcome mail.
- Billing mail is prepared only downstream of HMAC verification, persisted
  namespace ownership and entitlement synchronization. Its outbox rows commit with
  the webhook checkpoint. Browser checkout-return parameters never send mail.
- The organization owner receives purchase, invoice and cancellation mail. Delivery checks their
  current verified email and owner membership again, so a departed owner does not
  receive new billing details. Customer deletion cascades to private mail records.
- Each account gets one signup welcome. Each independent billing namespace gets
  one purchase welcome. Each payment gets one invoice/receipt notice, including
  renewals. Repeated webhooks do not recreate those messages.
- Cancellation mail uses the provider's current subscription, not event claims.
  `subscription.updated` and `subscription.canceled` queue one confirmation per
  namespace and provider cancellation timestamp; the eventual period-end event
  does not repeat the feedback request. Delivery rechecks the subscription:
  resumed, replaced or missing cancellations are suppressed, and a delayed
  message reflects the current end date or says the subscription has ended.
  Missing or invalid cancellation dates do not produce an invented confirmation.
- Cancellation emails identify the affected Cloud workspace or managed service,
  link to its scoped billing page, and do not imply sibling subscriptions have
  ended. They do not change access, provisioning, renewal or cancellation policy.
- Migration creates an empty outbox; it does not email existing accounts in bulk.
  Private delivery records are excluded from instance exports and transfers.

## Operations

The SaaS worker runs at startup and every minute as `cloud-customer-email:deliver`.
Cloud sends account and billing notices from `noreply@openship.io`. Signup and
purchase welcomes come from `support@openship.io`. Replies to welcomes and
cancellation notices reach the Support inbox. Customers can also open a ticket
from the link in either welcome.

Set the Cloud API service secret `OPENSHIP_SYSTEM_MAIL_API_KEY` to a send-only
OpenShip key for the verified `openship.io` domain. Cloud submits system mail
to its local `/api/mail/send` endpoint. Each recipient counts toward the plan
that owns the domain and is subject to its sending limits. To rotate the key,
save the replacement as a service secret, verify a delivery, then revoke the
old key. A failed submission stays on the selected transport.

Cloud deployments that omit this key use the Oblien owner client and require
a verified sender in the platform-owned `openship` namespace.

Cloud signup notices and verification codes share a limit per recipient of one
attempt per minute, five per rolling hour, and ten per rolling 24 hours.
Password resets have an independent one-minute recipient cooldown. Requests
suppressed by a recipient limit keep the usual public response and any
unexpired code already sent. Cloud OTP email endpoints share an additional
limit of 30 requests per hour per client IP alongside the existing auth limits.

Rows in `cloud_customer_email` retain delivery status, attempt count, lease and
timestamps. A worker claims one message at a time with a five-minute SQL lease.
Abandoned leases are recoverable after restart. Failures retry with exponential
backoff, capped at six hours, and stop after twelve attempts with status `failed`.
Errors are normalized before storage.
System job summaries expose sent, failed and canceled counts.

Outbox retries derive the same Oblien idempotency key from the saved delivery
identity, including after a lost response.
Operators should inspect failed deliveries before requeuing them.

Cancellation verification failures use the same bounded retry policy as submission
failures; they do not send an unverified goodbye. The migration only adds the
payload column and allowed message kind. It preserves existing delivery records
and does not send retrospective cancellation emails in bulk.

For a missing welcome, inspect the `signup:<user-id>` outbox row and the
`cloud-customer-email:deliver` job. Verified Google signups are eligible immediately,
but delivery occurs on the next worker tick. An existing account logging in again
does not receive another welcome. Pending messages retry on their scheduled attempt
after a sender configuration fix is deployed; terminal `failed` rows require an
operator review and requeue. A missing row can indicate an account created before
customer emails were deployed, or signup on a non-Cloud instance.
