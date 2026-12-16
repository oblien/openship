import { getLocale } from "next-intl/server";

import { getCopy } from "@/i18n/copy-server";
import { Link } from "@/i18n/Link";
import { SELF_HOST_CTA_HREF } from "@/lib/self-host-link";
import { Icon } from "@repo/ui/icons";
import { cloudPlanHref } from "@/lib/cloud-links";
import { cloudFrom, getCloudPricing } from "@/lib/pricing";

const STACKS = [
  { name: "Next.js", icon: "/app-logos/nextdotjs.svg" },
  { name: "Node", icon: "/app-logos/nodejs.svg" },
  { name: "Python", icon: "/app-logos/python.svg" },
  { name: "Go", icon: "/app-logos/go.svg" },
  { name: "Rust", icon: "/app-logos/rust.svg" },
  { name: "Docker", icon: "/app-logos/docker.svg" },
  { name: "Postgres", icon: "/app-logos/postgresql.svg" },
  { name: "Redis", icon: "/app-logos/redis.png" },
  { name: "Ruby on Rails", icon: "/app-logos/rubyonrails.svg" },
  { name: "Laravel", icon: "/app-logos/laravel.svg" },
  { name: "Django", icon: "/app-logos/django.svg" },
  { name: "Bun", icon: "/app-logos/bun.svg" },
];

export async function Hero() {
  const copy = await getCopy();

  const pricing = await getCloudPricing(await getLocale());
  const from = cloudFrom(pricing);
  const cloudHref = cloudPlanHref();

  return (
    <section className="landing-hero hero-section relative flex min-h-[100dvh] flex-col items-center justify-center overflow-hidden">
      {/* ═══════════════ Background layers ═══════════════ */}
      <div className="hero-grain absolute inset-0" aria-hidden="true" />
      <div className="hero-grid absolute inset-0" aria-hidden="true" />

      {/* ── Bottom aurora glow ── */}
      <div className="hero-aurora" aria-hidden="true">
        <div className="hero-aurora-core" />
        <div className="hero-aurora-wing hero-aurora-wing--left" />
        <div className="hero-aurora-wing hero-aurora-wing--right" />
      </div>

      {/* ═══════════════ Content ═══════════════ */}
      <div className="hero-content relative z-20 mx-auto w-full max-w-[860px] px-6 text-center">
        <Link href="/pricing" className="hero-cloud-price animate-fade-in-up">
          <span>OpenShip Cloud</span>
          {from && (
            <strong>
              {copy.rich("From <price>{amount}</price>/month", {
                amount: from,
                price: (amount) => <bdi dir="ltr">{amount}</bdi>,
              })}
            </strong>
          )}
          <Icon name="arrow-right" className="size-4" aria-hidden="true" />
        </Link>

        {/* Headline */}
        <h1 className="hero-title">
          <span className="block text-[clamp(2.5rem,5.5vw,4.25rem)] font-medium leading-[1.08] tracking-[-0.02em] th-text-heading">
            {copy("Deploy anything.")}
          </span>{" "}
          <span className="hero-headline-second block text-[clamp(2.5rem,5.5vw,4.25rem)] font-light italic leading-[1.08] tracking-[-0.015em]">
            {copy("Own everything.")}
          </span>
        </h1>

        <p className="hero-description mx-auto mt-6 max-w-[520px] text-[16px] leading-[1.65] th-text-body">
          {copy("Run apps and databases on OpenShip Cloud or your own servers.")}{" "}
          <Link className="hero-providers" href="/cloud-providers">
            {copy("Connect AWS, Cloudflare, Azure or Google Cloud.")}&nbsp;
            <Icon name="chevron-right" size={14} aria-hidden="true" />
          </Link>
        </p>

        <div className="hero-actions animate-fade-in-up animate-delay-300">
          <a href={cloudHref} className="th-btn rounded-full px-7 py-3 text-[15px]">
            {copy("Start on Cloud ")}
            <Icon name="arrow-right" className="size-4" aria-hidden="true" />
          </a>
          <Link
            href={SELF_HOST_CTA_HREF}
            className="th-btn-ghost rounded-full px-7 py-3 text-[15px]"
          >
            {copy("Self-host for free")}
          </Link>
        </div>
      </div>

      {/* ═══════════════ Stack ticker ═══════════════ */}
      <div className="animate-fade-in-up animate-delay-500 relative z-10 mt-16 w-full max-w-[820px] px-6">
        <p className="mb-6 text-center text-[13px] font-medium uppercase tracking-[0.1em] th-text-muted">
          {copy("Designed for your favorite stack")}
        </p>
        <div className="hero-ticker-mask overflow-hidden">
          <div className="hero-ticker flex w-max items-center">
            {[0, 1].map((i) => (
              <div
                key={i}
                className="flex shrink-0 items-center gap-12 pe-12"
                aria-hidden={i === 1}
              >
                {STACKS.map((s) => (
                  <div
                    key={`${i}-${s.name}`}
                    className="flex shrink-0 items-center gap-2.5 opacity-50"
                    style={{ filter: "grayscale(1) brightness(0.45) contrast(1.1)" }}
                  >
                    {/* eslint-disable-next-line @next/next/no-img-element */}
                    <img
                      src={s.icon}
                      width={26}
                      height={26}
                      alt=""
                      className="h-[26px] w-[26px] object-contain"
                      loading="lazy"
                    />
                    <span className="whitespace-nowrap text-[14px] font-medium th-text-secondary">
                      {s.name}
                    </span>
                  </div>
                ))}
              </div>
            ))}
          </div>
        </div>
      </div>

      {/* Edge fades */}
      <div className="hero-edge-fade-top absolute top-0 left-0 right-0 h-20" aria-hidden="true" />
      <div
        className="hero-edge-fade-bottom absolute bottom-0 left-0 right-0 h-40"
        aria-hidden="true"
      />
    </section>
  );
}
