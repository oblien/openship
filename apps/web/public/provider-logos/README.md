# Provider and database marks

The home page serves its stack icons locally. The Next.js, Python, Go, Rust, Docker,
Ruby on Rails, Laravel, Django and Bun files in `../app-logos` use the
[Simple Icons 16.38.0](https://github.com/simple-icons/simple-icons/tree/16.38.0/icons)
paths with the existing brand fills.

Railway uses the [Devicon v2.16.0 mark](https://github.com/devicons/devicon/blob/v2.16.0/icons/railway/railway-original.svg)
with black fill for light surfaces; its shape is unchanged. Node.js, PostgreSQL, MySQL and
MongoDB marks in `../app-logos` are unchanged from the same Devicon release.
These assets use the accompanying MIT license.

Vercel uses its [official symbol](https://vercel.com/geist/brands/assets/vercel-symbol-black.svg)
from the [Vercel brand assets](https://vercel.com/geist/brands).

Coolify uses its [official logo](https://github.com/coollabsio/coolify/blob/main/public/coolify-logo.svg).
Dokploy uses its [official symbol](https://github.com/Dokploy/dokploy/blob/canary/apps/dokploy/public/logo.svg).
Their combined migration guide uses the existing Server or Docker flow.

The shared `AppLogo` renderer uses the bundled Railway and Vercel assets in website and dashboard.
Migration social previews embed these local provider marks without an external image request.
The marks belong to their respective brands.

Share cards also use pinned [Simple Icons 16.38.0](https://github.com/simple-icons/simple-icons/tree/16.38.0/icons) glyphs. The comment in each SVG identifies its source. Heroku comes from the same Devicon release as Railway. The Valkey, Open WebUI and pgAdmin images are their respective GitHub organization avatars. Radicale uses its upstream [v3.9.0 web interface mark](https://github.com/Kozea/Radicale/blob/v3.9.0/radicale/web/internal_data/css/logo.svg).
Dokku uses the [mark from its documentation](https://github.com/dokku/dokku/blob/b39ff6c3f92193f0b8c936a555eeaf8342a59b40/docs/assets/dokku-logo.svg).

The deployments page uses the [Microsoft symbol](https://learn.microsoft.com/en-us/entra/identity-platform/media/howto-add-branding-in-apps/ms-symbollockup_mssymbol_19.svg) and the [Ultralytics logomark](https://github.com/ultralytics/assets/blob/main/logo/Ultralytics-logomark-color.png).
The Cloudflare and Salesforce marks come from [Devicon v2.16.0](https://github.com/devicons/devicon/tree/v2.16.0/icons). The Shopify mark comes from [Simple Icons 16.38.0](https://github.com/simple-icons/simple-icons/blob/16.38.0/icons/shopify.svg).
The Google DeepMind mark is its [official GitHub organization avatar](https://github.com/google-deepmind). The SAP mark comes from [Simple Icons 16.38.0](https://github.com/simple-icons/simple-icons/blob/16.38.0/icons/sap.svg).

The homepage shares the [dashboard](../../../dashboard/public/provider-logos/README.md)
marks for AWS, Azure and Google Cloud. AWS and Azure come from Devicon v2.16.0
under the bundled MIT license. The server rack is an original OpenShip illustration.
Google Cloud uses the [official gradient cloud icon](https://www.gstatic.com/cgc/super_cloud_gradient.png).

The example storefronts use [AWS Architecture Icons](https://aws.amazon.com/architecture/icons/),
[Microsoft's Azure service icons](https://learn.microsoft.com/en-us/azure/architecture/icons/) (v25)
and [Google Cloud's core product icons](https://cloud.google.com/icons).
The Workers, D1, KV and R2 marks are from
[Cloudflare's documentation](https://github.com/cloudflare/cloudflare-docs/tree/527511401c5a6339f18108366e16b25e2a1aab6c/src/icons)
under [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/), displayed in orange.

The Mail page uses the [SVG Logos collection](https://github.com/gilbarbara/logos/tree/875d71c5a8e4aa90a33f8b3ea15b8945de9cc183/logos)
for Claude, Codex, Model Context Protocol, Slack, Telegram, Discord, Microsoft Teams and X.
The OpenAI mark is shared with the [dashboard](../../../dashboard/public/icons/openai.png).
The marks belong to their respective owners.
