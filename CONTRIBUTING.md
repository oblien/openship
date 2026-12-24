# Contributing to Openship

Thanks for your interest in contributing! This guide covers everything you need to get started.

## Before you open an issue

Every issue must use exactly one of the repository's issue categories. Choose the matching form from
the **New issue** page; blank, untyped issues are not accepted.

| Category      | Title prefix    | Label           | GitHub issue type |
| ------------- | --------------- | --------------- | ----------------- |
| Bug           | `[Bug]`         | `bug`           | Bug               |
| Feature       | `[Feature]`     | `enhancement`   | Feature           |
| Improvement   | `[Improvement]` | `enhancement`   | Feature           |
| Documentation | `[Docs]`        | `documentation` | Task              |
| Question      | `[Question]`    | `question`      | Task              |

If you create an issue through an API, CLI, or AI assistant instead of the GitHub form chooser,
you must apply the matching title prefix, label, and GitHub issue type from the table above. Never
create a generic or untyped issue. Issues without a category are incomplete and may be closed.

## Before you open a pull request

**Bug fixes, tests, docs, and small self-contained improvements** are welcome as direct pull
requests — no need to ask first.

**New features, behavior changes, new dependencies, new endpoints, schema/migration changes, or
anything architectural** must start as an **issue** so we can agree on the feature *and* the
approach *before* any code is written. A PR for one of these without an agreed issue will likely be
closed unmerged — not because the idea is bad, but because settling direction after the code exists
wastes your effort and ours. The flow:

1. Open an issue describing the problem, the change you propose, and how you'd approach it.
2. Wait for a maintainer to agree on scope + approach (usually quick).
3. Implement it, and link the issue in your PR.

If you're unsure whether something counts as a "fix" or a "feature," open an issue and ask — that's
always the cheaper path.

### Pull request quality bar

Every PR is reviewed by a human, so make it easy to trust:

- **One change per PR.** One bug, or one agreed feature. Don't bundle unrelated changes.
- **Scope the diff.** Touch only the files your change needs. Do **not** reformat unrelated lines
  or "fix" pre-existing Prettier/lint drift on lines you aren't otherwise changing — run
  `bun format`, then review the diff and drop anything unrelated before you push.
- **Explain the why.** State what was broken (or what the linked issue agreed), and exactly how you
  verified it — the commands you ran and the before/after behavior.
- **Prove it.** Add a test that fails without your change and passes with it, and say so in the PR.
- **No test spam.** A test earns its place by catching a regression that could actually happen.
  Don't add tests to move a coverage number, and don't submit ones that assert a constant equals
  itself, re-check what the type system already guarantees, only verify that a mock you just wrote
  was called, or restate the implementation line by line. Those pass forever, catch nothing, and
  every future contributor pays to read and maintain them. Coverage percentage is not a review
  criterion — one test that genuinely fails without your change is worth more than twenty that
  can't fail at all.
- **Green before you open.** `bun run test`, the relevant typecheck (`bun run --cwd <workspace>
  lint`), and `bun format` all pass locally.

### Using AI assistants

AI tools are fine to use — but **you** are the author and are accountable for every line you submit:

- **Type every issue.** When an AI assistant opens an issue, it must use one of the five issue forms
  or apply the exact category mapping above. It must never create a generic or untyped issue.
- **Understand your whole diff.** If you can't explain a line in review, don't submit it.
- **Verify, don't trust.** Actually run the change and confirm it does what the PR claims. Do not
  paste generated code — or a generated PR description — that you haven't checked against the real
  codebase.
- **Keep it real and scoped.** The PRs that waste the most review time are plausible-looking but
  unverified: invented/nonexistent APIs, fixes for bugs that don't exist, sweeping reformats, or
  duplicates of open work. Low-effort, speculative, or spammy PRs (AI-generated or not) are closed
  on sight.

A focused, verified, well-explained PR — AI-assisted or not — is exactly what we want.

## Prerequisites

- [Bun 1.3.14](https://bun.sh/) (pinned in `.bun-version` and `package.json`)
- [Node.js 22 or newer](https://nodejs.org/) (see `.nvmrc` and `package.json`)
- OpenSSL on `PATH` for the API's TLS and WebSocket runtime regression tests
- Docker, when using the Compose stack or testing Docker-based deployments

## Development Setup

```bash
git clone https://github.com/oblien/openship.git
cd openship
bun install --frozen-lockfile
cp -n apps/api/.env.example apps/api/.env
cp -n apps/dashboard/.env.example apps/dashboard/.env
```

For a new local database, run `openssl rand -hex 32` and set `BETTER_AUTH_SECRET`
in `apps/api/.env` to the result. Keep the same key across restarts. If you have
data from an earlier development setup, read the [upgrade guidance](docs/installation.md#installation-secrets) first.

```bash
bun dev
```

This starts the API and dashboard used for local development:

| Service   | URL                   |
| --------- | --------------------- |
| Dashboard | http://localhost:3001 |
| API       | http://localhost:4000 |

Use the root scripts to run a different workspace or the full development graph:

```bash
bun dev:api          # API and its workspace dependencies
bun dev:dashboard    # Dashboard only
bun dev:web          # Marketing site (http://localhost:3009)
bun dev:desktop      # Electron desktop app
bun dev:email        # Email server and client
bun dev              # All workspace dev tasks
```

The root `.env.example` is for the Docker Compose stack. To run that stack instead, copy it
to `.env`, set separate random values for `BETTER_AUTH_SECRET` and `INTERNAL_TOKEN`,
and run `docker compose up -d --build`. Compose starts PostgreSQL, Redis, the API,
the dashboard, and the web app; its web app is exposed at `http://localhost:3000`.

## Project Structure

```
apps/
  api/            → Hono API engine (port 4000)
  cli/            → CLI tool (`openship deploy`)
  dashboard/      → Next.js deployment dashboard (port 3001)
  desktop/        → Electron desktop app and local service launcher
  email/          → Email engine and Zero server/client orchestrator
  web/            → Next.js marketing site (port 3009 in development)

packages/
  adapters/       → Docker, bare, and cloud runtimes plus infrastructure adapters
  core/           → Shared types, constants, utilities, errors
  db/             → Drizzle ORM schema + client + repositories
  db-email/       → Email-server Drizzle schemas + client
  onboarding/     → Shared onboarding flows, validation, and API client
  ui/             → Shared React components (Tailwind)
```

Most workspaces extend `tsconfig.base.json` at the repo root. The email client and server
maintain their own strict TypeScript configurations.

## Conventions

- **Commits**: [Conventional Commits](https://www.conventionalcommits.org/) - `feat:`, `fix:`, `docs:`, `chore:`
- **Branches**: `feat/`, `fix/`, `docs/`, `chore/`
- **Code style**: Prettier - run `bun format` before committing
- **Types**: TypeScript strict mode everywhere
- **Dashboard UI**: Follow the [dashboard design guide](docs/dashboard-design.md) for surfaces,
  controls, typography, responsive layouts, and catalog forms.

## Localization

Dashboard dictionaries live in `apps/dashboard/src/i18n/locales/<locale>/`. When adding or
updating a locale:

1. Keep the same files, nested keys, and interpolation placeholders (for example `{name}`)
   as the English dictionaries in `apps/dashboard/src/i18n/locales/en/`.
2. Register the locale in `apps/dashboard/src/i18n/index.ts` and expose it in the dashboard
   and onboarding language selectors.
3. Add a translated README under `docs/i18n/README.<locale>.md`, then add its language badge
   to the root README and every localized README.
4. Preserve product names, commands, URLs, code blocks, and established technical terms.
5. Run the dashboard tests, TypeScript check, and Prettier before submitting the change.

## API Module Pattern

Each API module lives in `apps/api/src/modules/<name>/` and follows this structure:

```
<name>.routes.ts        # Route definitions (Hono)
<name>.controller.ts    # Request handlers
<name>.service.ts       # Business logic
<name>.schema.ts        # TypeBox validation schemas
```

Shared modules (auth, projects, deployments, domains, webhooks, health) are always mounted. The `billing` module is **cloud-only** - it's only mounted when `CLOUD_MODE=true` in the environment.

## Adding a Cloud-Only Feature

If you're adding something that should only exist in the cloud version:

1. Gate it behind `CLOUD_MODE` in `apps/api/src/app.ts`
2. Make any required env vars (like Stripe keys) optional in `apps/api/src/config/env.ts`
3. Self-hosters should never see 500s from missing cloud config

## Adding an App to the Catalog

The one-click **Apps** catalog is data, not code — adding one is a small pull request that adds a
single JSON file. No TypeScript required.

1. Write `packages/core/src/apps/catalog/<id>.json` (start it with
   `"$schema": "https://openship.io/app.schema.json"` for editor autocomplete)
2. Regenerate the merged artifact and validate:

```bash
cd packages/core
bun scripts/gen-catalog.ts                  # rewrites src/apps/catalog.json (a drift test fails CI without it)
bunx vitest run src/apps/catalog.test.ts    # shape + referential validation for every app
```

3. Keep `"available": false` until it deploys cleanly end to end

Apps must be open-source, use an official image **pinned** to a version, and auto-generate any
credentials. Full walkthrough and field reference:

- **[Add an app](https://openship.io/docs/guides/add-an-app)** — builds a real two-service app step by step
- **[App catalog JSON](https://openship.io/docs/reference/app-catalog)** — every field

## Database

```bash
bun db:generate     # Generate Drizzle migration files from schema
bun db:push         # Push schema to dev database (no migration file)
bun db:migrate      # Run pending migrations (production)
bun run --cwd packages/db db:studio  # Open Drizzle Studio (database browser)
```

Schema lives in `packages/db/src/schema/`.

## Testing

Most workspaces run [Vitest](https://vitest.dev/), and most colocate tests with the code they
cover, so `foo.test.ts` sits next to `foo.ts`. Some group them under a `test/` directory
instead (`packages/adapters/test/`, `apps/cli/test/`), and `apps/email/server` uses Bun's
built-in test runner rather than Vitest. Follow whichever convention the workspace you are
editing already uses.

The rest of this section covers `apps/dashboard`, which is Vitest with colocated tests.

Run repository script tests with `bun run test:scripts`; CI includes them in its
Other packages job. The root `bun run test` command runs workspace tests and accepts
Turbo filters, such as `bun run test --filter=@repo/sdk`.

### Dashboard test environments

Dashboard tests use Node by default. Tests that need browser events opt into the
existing Happy DOM environment with `// @vitest-environment happy-dom`. Follow
`apps/dashboard/src/components/ui/button.test.tsx`: create a React root for each
test, wrap rendering and interactions in `act()`, and unmount the root and restore
globals during cleanup. Pure rendering tests can use `react-dom/server` in Node.

The `@/*` alias and automatic JSX runtime already match those used by the app.
Keep parser and other pure-logic tests on Node. Run a focused dashboard suite with
`bun run --cwd apps/dashboard test src/lib/dotenv.test.ts`, or omit the path for
all dashboard tests.

### Prove the test can fail

A test that cannot fail proves nothing. Before opening a PR, deliberately break the code
under test, confirm the test fails, then restore it. Say so in the PR description.

## Verification

The root test and build scripts run the corresponding tasks across the workspaces that
define them:

```bash
bun run test
bun run build
```

Run workspace checks directly when working on a single area. For example, the API typecheck
is `bun run --cwd apps/api lint`. Run `bun format` before committing and review the resulting
diff so unrelated files are not included.

## Need Help?

Open an issue or start a discussion - happy to help!
