import { useCopy } from "@/i18n/use-copy";

export function OpenSource() {
  const copy = useCopy();

  return (
    <section className="os-section">
      <div className="site-container os-container">
        <div className="os-grid">
          <div className="os-lead">
            <h2 className="os-headline">{copy("OpenShip is open source.")}</h2>
            <p className="os-body">
              {copy(
                "The dashboard, CLI, agents and cloud integrations are on GitHub. Inspect the code, change it for your team and run your own version.",
              )}
            </p>
            <div className="os-cta-row">
              <a
                className="os-btn os-btn--primary"
                href="https://github.com/oblien/openship"
                target="_blank"
                rel="noreferrer"
              >
                {copy("Star on GitHub")}
              </a>
              <a
                className="os-btn os-btn--ghost"
                href="https://github.com/oblien/openship/tree/main"
                target="_blank"
                rel="noreferrer"
              >
                {copy("Read the source")}
              </a>
            </div>
          </div>

          <aside className="os-side">
            <div className="os-license">
              <span className="os-license-eyebrow">{copy("Licensed under")}</span>
              <span className="os-license-name">Apache 2.0</span>
              <p className="os-license-note">
                {copy(
                  "Permissive licensing. Yours to use, modify, and ship anywhere - including in commercial and closed-source products.",
                )}
              </p>
            </div>

            <dl className="os-meta">
              <div className="os-meta-row">
                <dt>{copy("Runs on")}</dt>
                <dd>{copy("Linux, macOS, Windows. ARM and x86. Any cloud or your laptop.")}</dd>
              </div>
              <div className="os-meta-row">
                <dt>{copy("Telemetry")}</dt>
                <dd>{copy("Off by default. Opt in if you want to help improve the platform.")}</dd>
              </div>
              <div className="os-meta-row">
                <dt>{copy("Lock-in")}</dt>
                <dd>{copy("Plain Docker containers and standard manifests. Leave any day.")}</dd>
              </div>
              <div className="os-meta-row">
                <dt>{copy("Standards")}</dt>
                <dd>{copy("Docker, OCI, Let’s Encrypt, ACME, S3, SMTP.")}</dd>
              </div>
            </dl>
          </aside>
        </div>
      </div>
    </section>
  );
}
