import { SUPPORT_EMAIL } from "@repo/core";
import type { CustomerPaymentEmail, CustomerCancellationEmail } from "@repo/db/repos";

const escape = (s: string) =>
  s.replace(
    /[&<>"']/g,
    (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!,
  );
const button = (url: string, label: string) =>
  `<p style="margin:28px 0"><a href="${escape(url)}" style="display:inline-block;background:#111;color:#fff;text-decoration:none;padding:13px 22px;border-radius:10px;font-weight:600">${label}</a></p>`;
const layout = (title: string, body: string) =>
  `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width"></head><body style="margin:0;background:#f6f6f6;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif;color:#202020"><table role="presentation" width="100%" cellpadding="0" cellspacing="0"><tr><td style="padding:40px 20px"><table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:520px;margin:auto;background:white;border-radius:16px"><tr><td style="padding:36px;font-size:15px;line-height:1.65"><p style="margin:0 0 30px;font-weight:650">OpenShip</p><h1 style="font-size:25px;line-height:1.25;margin:0 0 24px">${title}</h1>${body}<p style="margin:32px 0 0;padding-top:20px;border-top:1px solid #eee;color:#777;font-size:12px">OpenShip · <a href="mailto:${SUPPORT_EMAIL}" style="color:inherit">${SUPPORT_EMAIL}</a></p></td></tr></table></td></tr></table></body></html>`;
const hello = (name: string) => `Hi ${name.trim() || "there"},`;
const help =
  "If you need a hand with setup, deployments, or billing, just reply to this email. We're here to help.";

function welcomeHelp(workspaceUrl: string) {
  const ticketUrl = new URL("/support?new=1", workspaceUrl).href;
  return {
    text: `${help} You can also open a support ticket in your workspace: ${ticketUrl}`,
    html: `<p>${help} You can also <a href="${escape(ticketUrl)}" style="color:#333">open a support ticket</a> in your workspace.</p>`,
  };
}

export function signupWelcome(name: string, workspaceUrl: string, plansUrl: string) {
  const support = welcomeHelp(workspaceUrl);
  return {
    subject: "Welcome to OpenShip",
    text: `${hello(name)}\n\nWelcome to OpenShip! This is the OpenShip Support team. Your workspace is ready.\n\n${support.text}\n\nOpen your workspace: ${workspaceUrl}\n\nIf you'd like a managed place to deploy, you can explore OpenShip Cloud whenever you're ready: ${plansUrl}\n\nOpenShip Support`,
    html: layout(
      "Welcome to OpenShip",
      `<p>${escape(hello(name))}</p><p>This is the OpenShip Support team. Your workspace is ready.</p>${support.html}${button(workspaceUrl, "Open your workspace")}<p>If you'd like a managed place to deploy, you can <a href="${escape(plansUrl)}" style="color:#333">explore OpenShip Cloud</a> whenever you're ready.</p><p>OpenShip Support</p>`,
    ),
  };
}

export function purchaseWelcome(name: string, payment: CustomerPaymentEmail, workspaceUrl: string) {
  const support = welcomeHelp(workspaceUrl);
  return {
    subject: "Welcome aboard — your OpenShip purchase is confirmed",
    text: `${hello(name)}\n\nThanks for choosing ${payment.productName}. Your payment is confirmed.\n\nOpen your workspace: ${workspaceUrl}\n\n${support.text}\n\nYour invoice or receipt arrives in a separate email.\n\nOpenShip Support`,
    html: layout(
      "Thanks for choosing OpenShip",
      `<p>${escape(hello(name))}</p><p>Your payment for <strong>${escape(payment.productName)}</strong> is confirmed.</p>${button(workspaceUrl, "Open your workspace")}${support.html}<p style="color:#777;font-size:13px">Your invoice or receipt arrives in a separate email.</p><p>OpenShip Support</p>`,
    ),
  };
}

const billingDate = new Intl.DateTimeFormat("en-US", {
  dateStyle: "long",
  timeStyle: "short",
  timeZone: "UTC",
});

export function manageTrialReminder(name: string, endsAt: Date, billingUrl: string, finalReminder: boolean) {
  const end = billingDate.format(endsAt);
  const subject = finalReminder
    ? "Your OpenShip Manage Basic trial ends within 24 hours"
    : "Your OpenShip Manage Basic trial ends soon";
  const notice = `Your free trial ends on ${end} UTC. Your apps will keep running on your servers, and you won’t be charged automatically.`;
  const next = "To keep deploying and monitoring through OpenShip, choose Basic or upgrade to Priority before your trial ends. Your paid term starts as soon as payment is confirmed.";
  const support = "If you’re unsure which plan fits your servers, reply to this email and I’ll help you choose.";
  const signoff = "Osama from OpenShip";
  return {
    subject,
    text: [hello(name), notice, next, billingUrl, support, signoff].join("\n\n"),
    html: layout(
      subject,
      `<p>${escape(hello(name))}</p><p>${notice}</p><p>${next}</p>${button(billingUrl, "Choose a Manage plan")}<p>${support}</p><p>${signoff}</p>`,
    ),
  };
}

export function invoiceEmail(name: string, payment: CustomerPaymentEmail, billingUrl: string) {
  const amount = new Intl.NumberFormat("en-US", {
    style: "currency",
    currency: payment.currency,
  }).format(payment.amountCents / 100);
  const document = payment.paymentId.startsWith("in_") ? "invoice" : "receipt";
  return {
    subject: `Your OpenShip ${document} — ${amount}`,
    text: `${hello(name)}\n\nYour ${amount} payment for ${payment.productName} is confirmed.\n\nPayment reference: ${payment.paymentId}\n\nView and download your ${document} through Payments & invoices: ${billingUrl}\n\nFor billing help, contact ${SUPPORT_EMAIL}.\n\nOpenShip Billing`,
    html: layout(
      `Your payment is confirmed`,
      `<p>${escape(hello(name))}</p><p>We've received your payment for ${escape(payment.productName)}.</p><p style="font-size:28px;font-weight:650;margin:24px 0">${amount}</p><p style="color:#777;font-size:13px;overflow-wrap:anywhere">Payment reference: ${escape(payment.paymentId)}</p>${button(billingUrl, `View ${document}`)}<p>You can open and download the ${document} through Payments &amp; invoices.</p><p style="font-size:13px;color:#777">For billing help, contact <a href="mailto:${SUPPORT_EMAIL}" style="color:inherit">${SUPPORT_EMAIL}</a>.</p>`,
    ),
  };
}

export function cancellationEmail(
  name: string,
  cancellation: CustomerCancellationEmail,
  billingUrl: string,
  now: Date,
) {
  const scheduled = cancellation.endsAt && Date.parse(cancellation.endsAt) > now.getTime();
  const end = scheduled
    ? billingDate.format(new Date(cancellation.endsAt!)) + " UTC"
    : null;
  const status = end
    ? `Renewal has been canceled for ${cancellation.productName}. Your subscription is scheduled to end on ${end}.`
    : `Your subscription to ${cancellation.productName} has ended.`;
  const feedback =
    "We'd love to hear about your experience with OpenShip. What worked well, and what could we do better?";
  const thanks = "Thank you for using OpenShip.";
  return {
    subject: "Your OpenShip subscription update",
    text: `${hello(name)}\n\n${status}\n\n${feedback}\n\n${help}\n\n${thanks}\n\nView your subscription: ${billingUrl}\n\nThe OpenShip team`,
    html: layout(
      "We're here to help",
      `<p>${escape(hello(name))}</p><p>${escape(status)}</p><p>${escape(feedback)}</p><p>${help}</p><p>${thanks}</p>${button(billingUrl, "View your subscription")}<p>The OpenShip team</p>`,
    ),
  };
}
