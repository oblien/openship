"use client";

import { Suspense, useEffect } from "react";
import { useSearchParams } from "next/navigation";
import { DESKTOP_MAIL_SETUP_LINK } from "@repo/core";
import { useI18n } from "@/components/i18n-provider";
import { Logo } from "@/components/logo";
import { Button } from "@/components/ui/button";

export default function MailSetupReturn() {
  return <Suspense><CheckoutReturn /></Suspense>;
}

// No account data or payment decisions here. The original form checks its own
// linked workspace, including when checkout ran in Desktop's external browser.
function CheckoutReturn() {
  const { t } = useI18n();
  const copy = t.emails.setup.relay;
  const params = useSearchParams();
  const desktop = params.get("desktop") === "1";
  const canceled = params.get("canceled") === "1";

  useEffect(() => {
    if (desktop) return;
    const timer = window.setTimeout(() => window.close(), 1200);
    return () => window.clearTimeout(timer);
  }, [desktop]);

  return (
    <main className="flex min-h-dvh items-center justify-center p-6 text-foreground">
      <div className="flex w-full max-w-sm flex-col items-center gap-5 text-center">
        <Logo />
        <div className="space-y-2" role="status">
          <h1 className="text-2xl font-medium">{canceled ? copy.cancelTitle : copy.returnTitle}</h1>
          <p className="text-sm leading-relaxed text-muted-foreground">{desktop ? copy.returnDesktop : copy.returnBrowser}</p>
        </div>
        {desktop ? (
          <Button asChild><a href={DESKTOP_MAIL_SETUP_LINK}>{t.billing.workspaces.returnToSetup}</a></Button>
        ) : (
          <Button onClick={() => window.close()}>{t.billing.workspaces.returnToSetup}</Button>
        )}
      </div>
    </main>
  );
}
