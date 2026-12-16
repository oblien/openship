# OpenShip search and cloud content review

A useful visit starts with a real hosting question and ends with a reader who can make a decision or complete a task. Track how often that leads to a first deployment, a successful import or a useful self-hosted installation. Treat impressions and citations as ways to find opportunities.

## Baseline on December 16, 2026

Two public checks ran during a change to the live site. The first found 1,890 general sitemap entries and a 404 for the cloud providers page. On the second, both [the provider guide](https://openship.io/cloud-providers) and [its Markdown version](https://openship.io/cloud-providers.md) returned 200 and the homepage already had its cloud and VPS title. Use that **second** check for the comparison.

| Sitemap | Live on second check | Local production build | Change |
| --- | ---: | ---: | --- |
| General pages | 1,930 | 1,930 | No change in count |
| Documentation | 241 | 252 | Cloud hub and ten English guides |
| Blog posts | 40 | 300 | 26 additional articles in ten languages |
| Total URLs | 2,211 | 2,482 | 271 new URLs |

These counts describe URLs offered for discovery. Search engines decide which pages to index and cite. The audit used public responses and a local build. No private impressions, conversions or rankings were available.

## Blog publishing checklist

The library has 30 distinct articles. Each has one English page and nine localized editions. The localized tutorials condense the explanations while retaining the commands and reference links. Dates reflect the publication batch. Category and search views point to the main blog canonical and request no indexing.

1. Run the example with sample data. Keep the exact command and enough output to check the conclusion. Label hypothetical prices, volumes and traffic as examples.
2. Capture the relevant interface in the isolated dashboard previews in `scripts/screenshots` or use terminal output from the exercise. This batch uses sample accounts and local test output. Check the crop at phone width and inspect it at full size for private details.
3. Save an optimized PNG in `apps/web/public/screenshots/blog` named for the article slug. Give every language a descriptive `imageAlt`. A post marked `featured` leads the blog. Keep that choice consistent across languages.
4. Link to a specific next step and verify the rendered post, Markdown, RSS, screenshot and social preview. Keep examples in selectable text as well as screenshots.

## What to measure

| Question | Entry pages | Useful next step |
| --- | --- | --- |
| Should I use managed compute or a VPS? | `/docs/cloud/hosting-options`, `/cloud-providers`, `/docs/cloud/size-a-server` | Review a plan or choose a server and start a deployment |
| Why did my deployment fail? | Compose article, health checks, 502 diagnosis, Next.js Docker guide | Find the failed step and reach a healthy release |
| Can I move without losing data? | Railway volumes, Vercel and PostgreSQL, rollback article, DNS cutover | Review an import, validate data and finish the move |
| Can the database handle the next release? | Connection pools and restore drill | Rehearse recovery or adjust the connection budget |

Record visits and next steps separately for each group. Measure completed actions only where existing, consented analytics can associate them with a visit. If attribution stops at the public website, report the outbound click and leave completed deployments unknown. Keep project names, private URLs, credentials and form values out of analytics.

## Release checks

Run from the repository root with workspace dependencies installed.

```sh
bun run --cwd apps/web lint
bun run --cwd apps/web test
bun run --cwd apps/web build
bun run --cwd apps/web test:metadata
```

The last command starts the production build locally. It reads HTML, canonical links, structured data, feeds, sitemaps, Markdown and social images. It also checks the language of breadcrumb destinations and app pages, follows internal HTML links from the homepage and validates fragment targets on sitemap pages.

The first crawl from the English homepage reached 451 of the 2,242 URLs. Rendering the language menu links in the initial HTML made all 2,242 reachable. After the blog expansion the same check covers 2,482 URLs. The cloud hub is one link from home and all ten guides are two links away. These distances describe the local build.

For content changes, run the examples in a disposable environment. This review built and served the Next.js standalone image, checked its static assets, ran the PostgreSQL 17 and Redis 7 Compose example and exercised the PostgreSQL restore and connection queries. The extended checks used a disposable Docker host and PostgreSQL 17 on a private socket. They covered Node layer reuse, missing context files, Redis service discovery and evictions, a volume after container replacement, two stop deadlines, conflicting bookings, lock contention, duplicate delivery, tied timestamps and a query plan on 100,000 rows. The order in the rollback article is illustrative. Recheck the provider import screens and domain instructions whenever those workflows change.

On release day, check the [live sitemap index](https://openship.io/sitemap.xml), [robots policy](https://openship.io/robots.txt), `/docs/cloud`, one migration guide, a post in each category, one non-English version and their Markdown links. Confirm a 200 response, the expected language and canonical URL, readable HTML without JavaScript and usable links on a phone. Use [URL Inspection](https://support.google.com/webmasters/answer/9012289?hl=en) to compare the live response and Google’s selected canonical. Submit the sitemap index once if the property has no current submission.

Check CDN rules as well as robots.txt. Keep private paths protected. [OpenAI documents separate controls](https://developers.openai.com/api/docs/bots) for search and training crawlers. Text exports help tools read the material. Keep the full answer on the public HTML page in line with [Google’s guidance on AI search](https://developers.google.com/search/docs/fundamentals/ai-optimization-guide).

## Review schedule

- **Day 0.** Save the preceding 28 complete days from [Search Console Performance](https://support.google.com/webmasters/answer/7576553?hl=en). Group by landing page, device, country and query. Split brand searches with `(?i)open[ -]?ship` and keep unreported queries separate. Record release dates and changes to existing pages. New pages have no prior baseline.
- **Day 7.** Check sitemap processing, indexing exclusions, mobile layout and Core Web Vitals where field data exists. Inspect selected canonicals and rendered links before rewriting a page that has no impressions.
- **Days 28 and 56.** Compare equal 28-day periods. Look at non-brand clicks, impressions, click-through rate at similar positions and next-step rates. Compare new pages with their own first complete period. Record [Bing citation trends](https://blogs.bing.com/webmaster/2026/2/Introducing-AI-Performance-in-Bing-Webmaster-Tools-Public-Preview/) by URL separately from referral visits. A citation alone gives no evidence of a signup.
- **Day 90.** Choose follow-up topics from repeated queries, support questions and failed site searches. If two pages answer the same question, improve the stronger page and consolidate links. If visitors leave after finding a solution, check task success before counting the visit as a failure.

## What to publish next

Prioritize reproducible work. Candidates include measuring real transfer rates for a large volume with many small files, comparing peak memory during a build and a rolling release, and measuring the impact of database connection reuse on tail latency. Publish the method, versions, assumptions and observed result. Review pricing and provider limits at each relevant release. Update dates only after substantive revisions.

Keep translated posts linked to their equivalents with [language alternates](https://developers.google.com/search/docs/specialty/international/localized-versions). Match [article metadata](https://developers.google.com/search/docs/appearance/structured-data/article) to visible titles, dates and authors. Share individual guides where they answer an actual question and collect corrections from readers. Avoid pages made by swapping provider names into a template.
