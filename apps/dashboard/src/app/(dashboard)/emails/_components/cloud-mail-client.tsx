"use client";

import { MailPlanScope } from "./mail-sending-context";

import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";
import Link from "next/link";
import { ServiceRenewalNotice } from "@/components/billing/ServiceRenewalNotice";
import { planResourceHref } from "@/lib/billing-links";
import { usePathname, useRouter, useSearchParams } from "next/navigation";
import { dedicatedInboxRecords, type ManagedMailSummary, type MailPlacement } from "@repo/contracts/managed-mail";
import { getActiveOrganizationId, subscribeActiveOrganization } from "@/lib/api/client";
import { managedMailApi } from "@/lib/api/managed-mail";
import { projectEnvironmentHref } from "@/context/project-environments";
import { getApiErrorMessage } from "@/lib/api";
import { useScopedMutation } from "@/hooks/use-scoped-resource";
import { mailPlanLabel, mailServiceLabel } from "@/components/billing/plan-presentation";
import { Icon } from "@repo/ui/icons";
import { DedicatedInboxWelcome, WebmailInstallButton } from "./dedicated-webmail-setup";
import { DedicatedInboxSetup } from "./dedicated-inbox-setup";
import { CloudMailPlans, mailPlanChoices, type MailPlanChoice } from "./cloud-mail-plans";
import { CloudMailSetup } from "./cloud-mail-setup";
import DropdownMenu from "@/components/ui/DropdownMenu";
import { PageContainer } from "@/components/ui/PageContainer";
import { Button } from "@/components/ui/button";
import { useCheckoutNavigation } from "@/components/billing/useCheckoutNavigation";
import { UnavailablePanel } from "@/app/(dashboard)/billing/_components/BillingUnavailable";
import { useI18n } from "@/components/i18n-provider";
import { MailAdminPanel } from "./admin/admin-panel";
import { changeMailPlanHref, emailPlansHref, parseMailProduct } from "@repo/core/managed-mail";
import { CloudMailAccess, ExistingMailConnection, MailWelcomeCard } from "./cloud-mail-access";
import { ManagedSending } from "./admin/managed-sending";

export function CloudMailClient({ instanceHref }: { instanceHref?: string } = {}) {
  const org = useSyncExternalStore(
    subscribeActiveOrganization,
    getActiveOrganizationId,
    () => null,
  );
  const query = useSearchParams();
  const returnedOrg = query.get("organizationId");
  if (returnedOrg && returnedOrg !== org)
    return (
      <PageContainer>
        <p>Switch to the organization that started this email checkout to view its subscription.</p>
        <Button variant="link" asChild>
          <Link href="/emails">View email for the current organization</Link>
        </Button>
      </PageContainer>
    );
  if (query.get("mailPlan") || query.get("mailView") === "plans")
    return (
      <MailRedirect
        href={emailPlansHref(
          query.get("mailPlan"),
          org,
          parseMailProduct(query.get("mailProduct")),
          Number(query.get("storageGB")) || undefined,
        )}
      />
    );
  return (
    <CloudMailService
      key={org + ":" + (query.get("serviceId") ?? query.get("mailProduct") ?? "")}
      organizationId={org}
      instanceHref={instanceHref}
    />
  );
}

function MailRedirect({ href, label }: { href: string; label?: string }) {
  const router = useRouter();
  const { t } = useI18n();
  useEffect(() => {
    router.replace(href);
  }, [href, router]);
  return (
    <PageContainer>
      <Link href={href}>{label ?? t.emails.cloudClient.browsePlans}</Link>
    </PageContainer>
  );
}

function CloudMailService({ organizationId, instanceHref }: {
  organizationId: string | null;
  instanceHref?: string;
}) {
  const { t } = useI18n();
  const [data, setData] = useState<ManagedMailSummary>();
  const [error, setError] = useState("");
  const [attempt, setAttempt] = useState(0);
  const [finishedAttempt, setFinishedAttempt] = useState(0);
  const provisioningPending = useRef(false);
  const [busy, setBusy] = useState(false);
  const checkout = useScopedMutation();
  const navigate = useCheckoutNavigation(checkout.setError);
  const params = useSearchParams();
  const selectedService = params.get("serviceId");
  const requestedView = params.get("mailView");
  const accountProduct = selectedService ? null : params.get("mailProduct");
  const landing = !selectedService && !requestedView && !accountProduct &&
    !["tab", "senderId", "senderView", "domain"].some(key => params.has(key));
  const scope = !selectedService && (landing || requestedView === "dedicated" || !!accountProduct) ? "plans" : "service";
  const path = usePathname();
  const router = useRouter();
  const copy = t.emails.cloudClient;
  function href(view: "overview" | "sending" | "connect", senderId?: string) {
    const query = new URLSearchParams(params.toString());
    query.delete("mailPlan");
    query.delete("tab");
    query.delete("domain");
    query.delete("senderId");
    query.delete("senderView");
    if (view === "sending" && requestedView === "dedicated") query.set("tab", "sending");
    else if (view === "overview") query.delete("mailView");
    else query.set("mailView", view);
    if (senderId) query.set("senderId", senderId);
    return query.size ? path + "?" + query : path;
  }
  useEffect(() => {
    let current = true;
    let timer: ReturnType<typeof setTimeout>;
    async function refresh() {
      try {
        const result = await managedMailApi.summary(selectedService, scope);
        if (!current) return;
        provisioningPending.current = !!result.service?.provisioning;
        setData(result);
        setError("");
      } catch (e) {
        if (current) setError(getApiErrorMessage(e, "Could not load your email plan."));
      } finally {
        if (current) {
          setFinishedAttempt(attempt);
          if (provisioningPending.current) timer = setTimeout(refresh, 15_000);
        }
      }
    }
    void refresh();
    return () => {
      current = false;
      clearTimeout(timer);
    };
  }, [attempt, selectedService, scope]);
  async function activate(placement: MailPlacement, serverId?: string) {
    if (!data) return;
    setBusy(true);
    setError("");
    try {
      const service = await managedMailApi.activate(placement, serverId);
      if (placement === "dedicated" || mailPlanChoices(data).length > 1) {
        router.push(serviceHref(service.id), { scroll: false });
        return;
      }
      setData({ ...data, service });
      if (service.provisioning) {
        provisioningPending.current = true;
        setAttempt((n) => n + 1);
      }
    } catch (e) {
      setError(getApiErrorMessage(e, "Could not activate mail."));
    } finally {
      setBusy(false);
    }
  }
  const serviceHref = useCallback(
    (id?: string, view?: "dedicated", product?: "sending" | "mailboxes") => {
      const query = new URLSearchParams(params.toString());
      for (const key of ["mailView", "tab", "domain", "serviceId", "senderId", "senderView", "mailProduct", "mailPack"]) query.delete(key);
      if (id) query.set("serviceId", id);
      if (view) query.set("mailView", view);
      if (product) query.set("mailProduct", product);
      return path + (query.size ? "?" + query : "");
    },
    [path, params],
  );
  const existingMailHost = data?.services?.find(item => !item.pendingCheckout) ?? data?.services?.[0];
  const choices = data ? mailPlanChoices(data) : [];
  const selectedSending = accountProduct === "sending" && choices.some(choice => choice.product === "sending");
  const billingHref = emailPlansHref(data?.pendingPlan, organizationId,
    data?.pendingProduct ?? (selectedSending ? "sending" : accountProduct === "mailboxes" ? "mailboxes" : data?.product));
  function choiceHref(choice: MailPlanChoice) {
    if (choice.serviceId) return serviceHref(choice.serviceId);
    if (choice.state === "payment") return emailPlansHref(choice.tier, organizationId, choice.product);
    return choice.product === "dedicated" ? serviceHref(undefined, "dedicated") : serviceHref(undefined, undefined, choice.product);
  }
  const privateChoices = choices.filter(choice => choice.product === "dedicated");
  const staleProduct = accountProduct && data?.accountPlans && !choices.some(choice => choice.product === accountProduct);
  if (staleProduct) return <MailRedirect href={serviceHref()} label={copy.title} />;
  const mailboxServiceId = accountProduct === "mailboxes" && data?.accountPlans?.mailboxServiceId;
  if (mailboxServiceId) return <MailRedirect href={serviceHref(mailboxServiceId)} label={copy.openDashboard} />;
  const readyHosts = data?.services?.filter(item => !item.pendingCheckout);
  const ambiguousHost = !selectedService && !accountProduct && !data?.service && !data?.plan &&
    requestedView !== "connect" && requestedView !== "dedicated" && (readyHosts?.length || data?.services?.length || 0) > 1;
  const showPlans = ((landing || ambiguousHost) && choices.length > 1) ||
    (requestedView === "dedicated" && !selectedService && !data?.reservedGrant && privateChoices.length > 1);
  if (showPlans) return (
    <CloudMailPlans choices={choices} href={choiceHref} browseHref={emailPlansHref(null, organizationId)}
      instanceHref={instanceHref} billingUnavailable={data?.billingUnavailable} sendingConfigured={data?.sendingConfigured} />
  );
  const onlyPlan = choices.length === 1 ? choices[0] : undefined;
  if (landing && onlyPlan?.serviceId && onlyPlan.serviceId !== data?.service?.id)
    return <MailRedirect href={choiceHref(onlyPlan)} label={copy.openDashboard} />;
  if (landing && onlyPlan?.state === "payment" && !onlyPlan.serviceId)
    return <MailRedirect href={choiceHref(onlyPlan)} label={copy.resumeCheckout} />;
  const pendingReservedPlan = data?.reservedGrant?.serviceId ? undefined : data?.reservedGrant?.plan;
  if (landing && onlyPlan?.product === "dedicated" && !onlyPlan.serviceId && pendingReservedPlan)
    return <MailRedirect href={choiceHref(onlyPlan)} label={copy.openDashboard} />;
  const dedicatedSetup = !selectedService && requestedView === "dedicated";
  const privateHost = data?.services?.find(item => item.placement === "dedicated" && item.id === (selectedService ?? data?.reservedGrant?.serviceId)) ??
    data?.services?.find(item => item.placement === "dedicated" && !item.pendingCheckout) ??
    data?.services?.find(item => item.placement === "dedicated");
  if (dedicatedSetup && privateHost && (!pendingReservedPlan || selectedService === privateHost.id)) {
    const query = new URLSearchParams(params.toString());
    query.delete("mailView");
    query.set("serviceId", privateHost.id);
    return <MailRedirect href={path + "?" + query} label={copy.openDashboard} />;
  }
  const service = dedicatedSetup || selectedSending ? null : data?.service;
  const webmailProject = service?.webmailProjectId;
  const loginUrl = !service?.provisioning && service?.webmailUrl;
  const webmail = loginUrl ? new URL(loginUrl) : null;
  const checkoutError = service?.provisioning === "payment" ? checkout.error : null;
  const capacity = data?.limits;
  if (
    !selectedService && !data?.plan && !service && existingMailHost &&
    requestedView !== "connect" && requestedView !== "dedicated"
  ) {
    const query = new URLSearchParams(params.toString());
    query.set("serviceId", existingMailHost.id);
    return <MailRedirect href={path + "?" + query} label={copy.openDashboard} />;
  }
  const senderPlan = selectedSending || !!data?.plan && !data.mailboxPlan && (data.product === "sending" || (!data.product && data.mailboxPlan === null));
  const connecting = requestedView === "connect";
  const canManageBilling = data?.canManageMailBilling !== false;
  const setupRestricted = !service && !!data && (data.canManageSenders === false ||
    (dedicatedSetup && !canManageBilling)) && !!(data.plan || data.sendingConfigured || pendingReservedPlan);
  const sending = !service && (
    (senderPlan && requestedView !== "dedicated") ||
    (!data?.plan && data?.sendingConfigured && requestedView === "sending")
  );
  const access = !!data && !service && !dedicatedSetup && (!data.plan || (landing && !!data.accountPlans && !choices.length));
  const mailboxView = service?.placement === "standard" || accountProduct === "mailboxes";
  const displayedPlan = dedicatedSetup ? pendingReservedPlan : mailboxView ? data?.mailboxPlan ?? data?.plan : data?.plan;
  const subscriptionTarget = mailboxView && data?.subscriptionPlan?.product === "sending" ? undefined : data?.subscriptionTarget;
  const renewal = canManageBilling && subscriptionTarget === "account" && data?.subscriptionPlan?.renewalGrace;
  const backToMail = connecting || (sending && !senderPlan);
  const backHref = backToMail
    ? href("overview")
    : choices.length > 1 || (selectedService && error)
      ? serviceHref()
      : instanceHref;
  const go = (target: string) => router.push(target, { scroll: false });
  const markSendingConfigured = () => setData(current => current && { ...current, sendingConfigured: true });
  const setup = service?.webmailSetup;
  const inboxDomain = service?.customerDns?.domain ?? setup?.inboxDomainDraft;
  const canPrepareInbox = !!service?.provisioning && !setup?.readyHostname && (!!service.customerDns ||
    (!!setup && setup.runtime?.engine !== "installing"));
  const domainQuery = new URLSearchParams(params.toString());
  for (const key of ["senderId", "senderView", "domain", "mailView"]) domainQuery.delete(key);
  if (inboxDomain) {
    domainQuery.set("tab", "dns");
    domainQuery.set("domain", inboxDomain);
  } else {
    domainQuery.set("tab", "domains");
    domainQuery.set("mailView", "add-domain");
  }
  const domainSetupHref = canPrepareInbox ? "?" + domainQuery : undefined;
  const addingDomain = requestedView === "add-domain";
  const explicitSetupSender = addingDomain ? params.get("senderId") : null;
  const setupSenderId = explicitSetupSender ?? setup?.inboxSenderId;
  const inboxSetup = canPrepareInbox && service && (addingDomain ||
    (!!inboxDomain && params.get("tab") === "dns" && params.get("domain") === inboxDomain)) ? (
    <DedicatedInboxSetup key={service.id + ":" + ((addingDomain ? explicitSetupSender : setupSenderId) ?? "")} serviceId={service.id} dns={service.customerDns} draft={setup?.inboxDomainDraft}
      senderId={setupSenderId} allowSending={!!setup}
      hostStatus={setup?.needsHostAssignment && <Link className="underline" href="/support?new=1&topic=billing">{copy.requestMailHost}</Link>}
      onDraftSaved={(domain, senderId) => {
        setData(current => current?.service?.id === service.id && current.service.webmailSetup ? {
          ...current, service: { ...current.service, webmailSetup: { ...current.service.webmailSetup, inboxDomainDraft: domain, inboxSenderId: senderId } },
        } : current);
        setAttempt(n => n + 1);
      }}
      onBack={() => router.push(serviceHref(service.id) + "&tab=domains", { scroll: false })}
      onVerified={domain => {
        setAttempt(n => n + 1);
        router.replace(serviceHref(service.id) + "&tab=dns&domain=" + encodeURIComponent(domain), { scroll: false });
      }} />
  ) : undefined;
  const provisioning = service?.provisioning && (service.webmailSetup ? (
    <DedicatedInboxWelcome href={domainSetupHref} saved={!!inboxDomain} runtime={setup?.runtime} needsHostAssignment={setup?.needsHostAssignment} />
  ) : service.customerDns ? (
    <div className="space-y-3 rounded-2xl bg-card p-5">
      <Button asChild><Link href={domainSetupHref!}>{inboxDomain ? t.emailsAdmin.overview.reviewDns : copy.addMailboxDomain}</Link></Button>
      {!webmailProject && <p className="text-sm text-muted-foreground">{copy.dedicatedWebmailHint}</p>}
    </div>
  ) : (
    <div className="space-y-3 rounded-2xl bg-card p-5 text-sm">
      <p role="status">
        {service.provisioning === "payment"
          ? copy.paymentStatus
          : service.provisioning === "vm"
            ? copy.vmStatus
            : service.provisioning === "network"
              ? "Your VM is reserved. Installation starts once OpenShip confirms its mail worker and network routing."
              : "Preparing mail on your VM. Mailboxes will appear once DNS and webmail are ready."}
      </p>
      {service.provisioning === "payment" && (
        <Button
          disabled={checkout.busy || data?.billingUnavailable || data?.checkoutEnabled === false || (data?.dedicatedEnrollmentEnabled ?? data?.hostedEnrollmentEnabled) === false}
          onClick={async () => {
            const result = await checkout.execute(() => managedMailApi.order(service.id, "resume"));
            if (result) navigate(result.url);
          }}
        >
          {copy.resumeCheckout}
        </Button>
      )}
      {service.provisioning === "network" && data?.product !== "dedicated" && (
        <Button
          variant="outline"
          disabled={busy}
          onClick={async () => {
            setBusy(true);
            try {
              await managedMailApi.cancelVmRequest(service.id);
              setAttempt((n) => n + 1);
            } catch (e) {
              setError(getApiErrorMessage(e, "Could not cancel this VM request."));
            } finally {
              setBusy(false);
            }
          }}
        >
          Cancel VM request
        </Button>
      )}
    </div>
  ));
  const grantSetup = dedicatedSetup && pendingReservedPlan && (data?.reservedHostingAvailable ? (
    <section className="space-y-4 rounded-2xl bg-card p-5">
      <p role="status" className="text-sm text-muted-foreground">{copy.reservedDescription}</p>
      <Button disabled={busy} onClick={() => activate("dedicated")}>{busy ? copy.activating : copy.activate}</Button>
    </section>
  ) : <DedicatedInboxWelcome busy={busy} onStart={async () => {
    setBusy(true);
    try {
      const { serviceId } = await managedMailApi.startDedicatedInbox();
      go(serviceHref(serviceId) + "&tab=domains&mailView=add-domain");
    } catch (cause) {
      setError(getApiErrorMessage(cause, copy.addMailboxDomain));
    } finally {
      setBusy(false);
    }
  }} />);
  const sendingServiceId = service?.id ?? (dedicatedSetup && pendingReservedPlan ? "reservation" : undefined);
  return (
    <MailPlanScope key={sendingServiceId ?? "account"} serviceId={sendingServiceId} summary={data}>
    <PageContainer>
      <header className="mb-5 flex flex-wrap items-center justify-between gap-3">
        <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-3">
            <h1 className="text-2xl font-medium tracking-tight">
              {connecting ? copy.connectTitle : selectedSending || (sending && !senderPlan) ? copy.apiTitle : service || displayedPlan ? "OpenShip Mail" : copy.title}
            </h1>
            {displayedPlan && !connecting && (
              <span className="rounded-lg bg-secondary px-2 py-1 text-xs font-medium">
                {mailPlanLabel(displayedPlan, copy.included)}
              </span>
            )}
          </div>
          {!connecting && service && requestedView !== "dedicated" && (
            <p className="mt-1 text-sm text-muted-foreground">
              {mailServiceLabel("mailboxes", service.placement, copy)}
            </p>
          )}
        </div>
        {backHref && (connecting || dedicatedSetup || (error && !data)) && (
          <Button asChild variant="ghost" size="sm"><Link href={backHref}>
            {connecting ? t.emailsAdmin.shared.cancel : copy.plans}
          </Link></Button>
        )}
        {data && !connecting && !access && !dedicatedSetup && !setupRestricted && (
          <div className="flex flex-wrap items-center gap-2">
            {webmail && (
              <Button asChild>
                <a href={webmail.href} target="_blank" rel="noopener noreferrer"
                  aria-label={`${t.emailsAdmin.overview.openWebmail} (${webmail.host})`}>
                  <bdi className="max-w-[60vw] truncate">{webmail.host}</bdi><Icon name="arrow-up-right" />
                </a>
              </Button>
            )}
            {setup?.readyHostname && setup.needsInstall && service && <WebmailInstallButton serviceId={service.id} />}
            {webmailProject && (
              <Button asChild variant="secondary">
                <Link href={projectEnvironmentHref(webmailProject, "overview")}>{copy.manageMailApp}</Link>
              </Button>
            )}
            {canManageBilling && mailboxView && !subscriptionTarget && displayedPlan === "included" && !data.billingUnavailable && (
              <Button asChild variant="secondary"><Link href={emailPlansHref(null, organizationId, "mailboxes")}>{copy.moreMailboxesDomains}</Link></Button>
            )}
            {canManageBilling && subscriptionTarget && !renewal && (
              <Button asChild variant="secondary">
                <Link href={changeMailPlanHref(subscriptionTarget, organizationId)}>{t.billing.workspaces.changePlan}</Link>
              </Button>
            )}
            {canManageBilling && data.pendingPlan && (
              <Button asChild variant="secondary">
                <Link href={billingHref}>{copy.resumeCheckout}</Link>
              </Button>
            )}
            <DropdownMenu
              triggerLabel={copy.options}
              actions={[
                ...(backHref ? [{
                  id: "mail-home",
                  label: backHref === instanceHref ? "Back to instance mail" : copy.title,
                  icon: <Icon name="mail" />,
                  onClick: () => go(backHref),
                }] : []),
                ...(canManageBilling ? [{
                  id: "plans",
                  label: copy.plans,
                  icon: <Icon name="credit-card" />,
                  onClick: () => go(billingHref),
                }] : []),
                {
                  id: "connect",
                  label: copy.connectAction,
                  icon: <Icon name="server" />,
                  onClick: () => go(href("connect")),
                },
                ...(!webmailProject ? [{
                  id: "apps",
                  label: copy.manageAction,
                  icon: <Icon name="mail" />,
                  onClick: () => go("/apps"),
                }] : []),
              ]}
            />
          </div>
        )}
      </header>
      {renewal && !connecting && (
        <ServiceRenewalNotice grace={renewal}>
          <Button asChild variant="secondary" size="sm">
            <Link href={planResourceHref({ product: "email", organizationId: organizationId ?? undefined }, "payment")}>
              {t.billing.hub.reviewPayment}
            </Link>
          </Button>
        </ServiceRenewalNotice>
      )}
      {(error || checkoutError) && !connecting && (
        <div role="alert" className="mb-4 text-sm">
          {error || checkoutError}{" "}
          {error && (
            <Button variant="outline" onClick={() => setAttempt((n) => n + 1)}>
              Retry
            </Button>
          )}
        </div>
      )}
      {!data && !error && !connecting && (
        <div
          aria-label="Loading email service"
          className="h-36 animate-pulse rounded-xl bg-muted"
        />
      )}
      {data?.billingUnavailable && !connecting && (
        <p role="status" className="mb-4 text-sm">
          Email billing is temporarily unavailable.
        </p>
      )}
      {connecting ? (
        <ExistingMailConnection />
      ) : setupRestricted ? (
        <UnavailablePanel title={copy.setupAccessTitle} description={copy.setupAccessDescription} />
      ) : dedicatedSetup && data && !pendingReservedPlan ? (
        <section className="space-y-4 rounded-2xl bg-card p-5">
          <h2 className="font-medium">{copy.dedicatedTitle}</h2>
          {!data.billingUnavailable && <Button asChild>
            <Link href={emailPlansHref(null, organizationId, "dedicated")}>{copy.browsePlans}</Link>
          </Button>}
        </section>
      ) : sending && senderPlan && data ? (
        <MailAdminPanel managed limits={capacity} sendingConfigured={data.sendingConfigured} onRefresh={markSendingConfigured}
          setup={{
            sendingOnly: true,
            mailboxes: selectedSending && choices.some(choice => choice.product !== "sending")
              ? <Button asChild variant="secondary"><Link href={serviceHref()}>{copy.plans}</Link></Button>
              : existingMailHost
              ? <MailRedirect href={serviceHref(existingMailHost.id) + "&tab=mailboxes"} label={copy.openDashboard} />
              : !canManageBilling ? <MailWelcomeCard title={copy.hostingTitle} description={copy.mailboxOwnerHint} />
              : <MailWelcomeCard title={copy.inboxOfferTitle} description={copy.inboxOfferDescription}>
                  <Button asChild className="mt-6">
                    <Link href={emailPlansHref(null, organizationId, "mailboxes")}>
                      {copy.viewMailboxPlans}<Icon name="arrow-right" className="rtl:rotate-180" />
                    </Link>
                  </Button>
                </MailWelcomeCard>,
          }} />
      ) : sending ? (
        <ManagedSending canAddDomain={!!data?.plan} configured={data?.sendingConfigured} allowance={capacity?.recipients}
          onConfigured={markSendingConfigured} />
      ) : access ? (
        <>
          <CloudMailAccess
            plansHref={billingHref}
            connectHref={href("connect")}
            pending={!!data?.pendingPlan}
          />
          {data?.sendingConfigured && (
            <Button asChild variant="link" className="mt-3">
              <Link href={href("sending")}>{copy.sendingActivity}</Link>
            </Button>
          )}
        </>
      ) : service?.provisioning === "payment" ? provisioning : service && (!service.provisioning || setup?.readyHostname) ? (
        <MailAdminPanel
          key={service.id}
          mailboxDomain={inboxDomain}
          managed
          limits={capacity}
          sendingConfigured={data?.sendingConfigured}
          serverId={service.id}
          mailHost={service.provisioning ? setup?.readyHostname : service.hostname}
          status={{
            active: false,
            steps: [],
            ...(service.customerDns?.domain && {
              domain: service.customerDns.domain,
              dnsRecords: dedicatedInboxRecords(service.id, service.customerDns.domain, service.customerDns.ipv6),
            }),
            webmail: webmail ? { installed: true, url: webmail.href, hostname: webmail.hostname } : undefined,
          }}
          onRefresh={() => setAttempt((n) => n + 1)}
          onForgotten={() => setAttempt((n) => n + 1)}
        />
      ) : (
        data && (
          <CloudMailSetup
            data={dedicatedSetup ? { ...data, sendingConfigured: false } : data}
            busy={busy}
            availabilityCheck={attempt !== finishedAttempt ? "checking" : finishedAttempt > 0 && !error ? "checked" : "idle"}
            onActivate={activate}
            onRetry={() => setAttempt(n => n + 1)}
            onDomainConnected={nextHref => {
              markSendingConfigured();
              if (sendingServiceId === "reservation") setAttempt(n => n + 1);
              go(nextHref);
            }}
            sendingHref={id => href("sending", id)}
            limits={dedicatedSetup ? data.reservedGrant?.limits : capacity}
            provisioning={grantSetup || provisioning}
            mailboxDomain={inboxDomain} inboxDomainSetup={inboxSetup} domainSetupHref={inboxDomain ? undefined : domainSetupHref}
          />
        )
      )}
    </PageContainer>
    </MailPlanScope>
  );
}
