import { Icon } from "@repo/ui/icons";
import { getCopy } from "@/i18n/copy-server";
import { Link } from "@/i18n/Link";
import { getMarketplaceApps } from "@/lib/app-catalog";
import { APP_CATEGORY_LABELS } from "@/lib/app-marketplace";
import { AppShelf } from "./app-shelf";

const featuredIds = [
  "wordpress",
  "mongodb",
  "n8n",
  "supabase",
  "convex",
  "grafana",
  "nextcloud",
  "ghost",
  "posthog",
  "immich",
  "appwrite",
  "ollama",
  "jellyfin",
  "minio",
];

export async function AppsShowcase() {
  const copy = await getCopy();
  const apps = await getMarketplaceApps();
  const featured = featuredIds.flatMap((id) => {
    const app = apps.find((entry) => entry.id === id && entry.available);
    if (!app) return [];
    return [
      {
        id,
        name: app.name,
        logo: app.logo,
        category: copy(APP_CATEGORY_LABELS[app.category]),
        description: copy(app.description),
      },
    ];
  });

  return (
    <section id="apps" className="site-container ha-section" aria-labelledby="home-apps-title">
      <header className="spotlight-intro">
        <h2 id="home-apps-title" className="spotlight-title">
          {copy("Pick an app.")} <em>{copy("Skip the setup.")}</em>
        </h2>
        <p>
          {copy(
            "Choose a template and a destination. OpenShip connects the services and sets up storage for you.",
          )}
        </p>
      </header>

      {featured.length > 0 && (
        <fieldset className="ha-stage">
          <legend className="sr-only">{copy("The app catalog")}</legend>
          <AppShelf apps={featured} />
        </fieldset>
      )}
      <Link href="/apps" className="ha-all">
        {copy("Browse all {count} apps", { count: apps.length })}{" "}
        <Icon name="arrow-right" size={17} aria-hidden="true" />
      </Link>
    </section>
  );
}
