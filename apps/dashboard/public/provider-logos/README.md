# Provider logos

## AI Agents

The welcome card reuses the shared Codex and Claude icons. Grok uses the same
[LobeHub SVG](https://github.com/lobehub/lobe-icons/blob/master/packages/static-svg/icons/grok.svg)
as BytesMap, under the bundled `LICENSE.lobehub` (MIT). Antigravity uses the
[official full-color icon](https://antigravity.google/assets/image/brand/antigravity-icon__full-color.svg)
from Google's [press assets](https://antigravity.google/press), retrieved 2026-11-12.
Both are bundled locally and rendered through `IconArtwork`: Grok follows the
foreground with a mask; Antigravity retains its brand colors. The marks identify
their respective products, not new native runtime integrations. Antigravity links
to the existing MCP setup; Grok uses the existing custom API connection.

## Infrastructure

Railway and Vercel migration connections share the `AppLogo` renderer. Railway uses
the [Devicon v2.16.0 mark](https://github.com/devicons/devicon/blob/v2.16.0/icons/railway/railway-original.svg)
under the MIT license below, with black fill for light surfaces. Vercel uses its
[official black symbol](https://vercel.com/geist/brands/assets/vercel-symbol-black.svg)
from the [brand assets](https://vercel.com/geist/brands). Both monochrome marks invert
on dark and dim surfaces; their shapes are unchanged. Copies are bundled in dashboard
and website assets so they load without a third-party image request.

The shared migration service cards also use PostgreSQL, MySQL and MongoDB marks
from [Devicon v2.16.0](https://github.com/devicons/devicon/tree/v2.16.0/icons),
bundled unchanged in both apps' `public/app-logos` directories under the same MIT
license. These retain their original brand colors.

These SVGs are bundled locally for self-hosted and offline dashboards.
`InfrastructureProviderLogo` renders them through the shared `AppLogo` component;
Custom uses the shared network glyph. Provider names and network types come from
the capabilities catalog.

- OVHcloud uses the [symbol from its website](https://www.ovhcloud.com/icon.svg). DigitalOcean uses the black icon from its [RGB logo kit](https://www.digitalocean.com/press/brand).
- Google Cloud uses its [gradient cloud icon](https://www.gstatic.com/cgc/super_cloud_gradient.png).
- Hetzner and Scaleway use [Simple Icons 13.21.0](https://github.com/simple-icons/simple-icons/tree/13.21.0/icons), distributed under [CC0](https://github.com/simple-icons/simple-icons/blob/13.21.0/LICENSE.md).
- AWS, Azure and Cloudflare use [Devicon v2.16.0](https://github.com/devicons/devicon/tree/v2.16.0/icons), distributed under the [MIT license](https://github.com/devicons/devicon/blob/v2.16.0/LICENSE).

The marks belong to their respective brands. Network profiles for Hetzner
Dedicated and Hetzner Cloud share the Hetzner mark.

The VM picker uses the archived [January 2023 AWS family icons](https://d1.awsstatic.com/webteam/architecture-icons/q1-2023/Asset-Package_01312023.d59bb3e1bf7860fb55d4d737779e7c6fce1e35ae.zip) and the R5d icon from the [January 2022 set](https://d1.awsstatic.com/webteam/architecture-icons/q1-2022/Asset-Package_01312022.735e45eb7f0891333b7fcce325b0af915fd44766.zip). The local SVG sprite preserves the source paths and colors. Symbol IDs match exact EC2 families across their sizes. OpenShip renders a text badge for newer family codes and uses its workload icons for recognized Azure VM series. Generic resource artwork comes from the [AWS Architecture Icons](https://aws.amazon.com/architecture/icons/) and [Azure Architecture Icons](https://learn.microsoft.com/en-us/azure/architecture/icons/).

## Git providers

GitHub uses the black Invertocat SVG from the [GitHub Brand Toolkit](https://brand.github.com/foundations/logo), rendered white on dark and dim surfaces. The GitLab connection mark is rasterized from the [Devicon GitLab artwork](https://github.com/devicons/devicon/blob/master/icons/gitlab/gitlab-original.svg), covered by the bundled Devicon license.

Topology uses the CloudFront, Lambda and S3 service marks from the [SVG Logos collection](https://github.com/gilbarbara/logos).

AWS Compose uses the original 64px ECS, Elastic Load Balancing, RDS, Aurora, ElastiCache, EFS and EventBridge SVGs from the [AWS Architecture Icons](https://aws.amazon.com/architecture/icons/) [July 2026 release](https://d1.awsstatic.com/onedam/marketing-channels/website/public/shared/architecture-icon-release/Icon-package_07312026.5846e92413caa21490223536cc97f1269e44fa92.zip).
