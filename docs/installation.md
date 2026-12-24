# Installing Openship

Openship runs in three shapes. Pick by **who uses it** and **whether it must be reachable when your machine is off**.

| Setup | Use when | How Openship runs |
|---|---|---|
| **Desktop app** | It's just you. Private. | Control plane runs **on your machine**, drives your server(s) over SSH. Nothing about Openship is exposed to the internet. |
| **Self-hosted on a server** | A team, always-on, remote access, CI / push-to-deploy | Control plane runs **on a Linux box** at a public URL, login required, invite-only. |
| **Openship Cloud** | Zero ops | Managed for you. |

---

## Solo / private → use the Desktop app (recommended)

For a single operator this is the best model: the control plane lives **locally** and manages your servers end-to-end over SSH. Openship itself has **no public app and no open port** — the only thing that ever goes public is an app *you* give a domain to. Smallest attack surface, nothing to secure.

**When this is the wrong choice:** the dashboard is only up while your machine is. No teammate access, no access from your phone, and push-to-deploy webhooks need a stable public endpoint your laptop isn't. If you need any of those, run Openship on a server (below).

**Install:**
- Download for your OS at [openship.io](https://openship.io), or run `openship install` (fetches the desktop build).
- On first launch, connect what you want to manage:
  - **This Machine** — manage the local box.
  - **Another Server** — add a remote server over SSH (host, user, key). Test Connection, then manage it.

### Recover projects after reinstalling Desktop

If you have an instance export, import it from **Settings → Data transfer** to restore
the controller's saved configuration. If you no longer have the local data, reconnect
the VPS over SSH. Open its **Actions → Import existing project**, select **Scan server**,
and choose **Recover project** for the running OpenShip project. If the server already
has migration history, select **New migration** to reach the scan.

Review each project before re-importing it. OpenShip reattaches the live containers and
preserves their volumes. It restores the saved project snapshot when one is available
and otherwise reconstructs the project from the running containers.

---

## Team / always-on → install Openship on a server

Two ways to stand up the control plane on a Linux box. Point your domain's **DNS A record at the server first**.

### A) From the Desktop app

Add the server (SSH), then **install Openship onto it like any other app** — pick the server, install Openship, and it runs as an always-on app on that box with its own domain. Use this to promote from "local desktop control" to "always-on server" without touching a terminal.

### B) With the CLI (on the server)

Install the CLI, then just run **`openship`** — an interactive wizard walks you through it: it creates the **first admin**, attaches your domain, and installs Openship as a boot service. Run `openship` again later to manage the running instance.

```bash
curl -fsSL https://get.openship.io | sh      # install  (or: npm i -g openship)
openship                                     # interactive setup, then control panel
```

Prefer a one-shot, flag-driven setup for CI / headless boxes? Drive `openship up` directly instead of the wizard:

```bash
openship up --public-url https://ops.example.com
```

- `openship up` installs the same background service the wizard does (starts on boot, auto-restarts), driven entirely by flags.
- `--public-url <url>` makes the dashboard reachable at your domain. Login is required; everyone else joins by invite only.
- `--managed-edge` also installs OpenResty + a free Let's Encrypt cert on the box and routes your domain to the dashboard — no separate reverse proxy needed. Omit it if you run your own proxy in front.
- One-off attached run instead of a service: `openship up --foreground`.

Once it's up, **Openship registers itself as an app** (dashboard → Apps → *Openship*): manage its domain, tail its logs, and see it *Live* like any other app.

---

## Docker

Self-host the pull-based stack — Postgres, Redis, API, dashboard, and the OpenResty edge on :80/:443. It lives in `docker/docker-compose.yml` and pulls published images (no build). Run it from the repo root:

```bash
git clone https://github.com/oblien/openship.git && cd openship
cp -n .env.example .env
# Set BETTER_AUTH_SECRET and INTERNAL_TOKEN in .env before the first start.
docker compose --env-file .env -f docker/docker-compose.yml up -d
```

Linux only (the edge needs host networking); pin `OPENSHIP_VERSION` in `.env` for reproducible upgrades, and build from source instead with `-f docker/docker-compose.build.yml … up -d --build`.

> The repo-root `docker-compose.yml` is a different file — the SaaS / from-source control plane (builds from source, ships the marketing site, no edge or Docker socket). It does not self-host your apps.

### Installation secrets

`openship up` and Desktop generate and save a private key for each new installation.
For a manual installation, run `openssl rand -hex 32` separately for `BETTER_AUTH_SECRET` and
`INTERNAL_TOKEN`. Save both in `.env` and keep a secure backup. All API replicas using
the same database need the same `BETTER_AUTH_SECRET`.

**Upgrading an existing installation** — Keep your original key. Changing it in place
prevents OpenShip from reading stored credentials and environment variables.
If the key is missing, restore it from your backup before starting the API.

**Moving off the old development placeholder** — If a local database used the example
key, back it up before upgrading. Use the previous version in an isolated environment
to export the instance with a passphrase under **Settings → Data transfer**.
Import the encrypted export into a fresh installation with its own private key.
Verify the restored data before retiring the original database. Rotate any credentials
that may have been exposed. An empty development database can start with a new key.

### Postgres won't start (`could not write to file … Operation not permitted`)

If the `postgres` container aborts during first boot with an `initdb` error like `could not write to file "pg_wal/xlogtemp.NN": Operation not permitted`, the database volume is on a filesystem that rejects the low-level operations Postgres needs (this is an `EPERM`, not a permission/uid problem). New installs already keep the data directory in a subdirectory of the volume (`PGDATA=/var/lib/postgresql/data/pgdata`) to sidestep the common variants automatically, so first clear the aborted volume and retry:

```bash
docker compose -f docker/docker-compose.yml down -v   # removes the half-initialized volume
docker compose --env-file .env -f docker/docker-compose.yml up -d
```

> **Upgrading an older raw-`docker compose` install** whose database was created at the volume root (before this default)? Set `PGDATA=/var/lib/postgresql/data` in your `.env` before `up`, or Postgres will initialize a fresh empty database. Your old data is never deleted — it stays in the volume, unused, until you point `PGDATA` back. (The `openship up` CLI handles this automatically.)

If it still fails, the incompatibility is at the host/kernel level. Check:

```bash
systemd-detect-virt                                   # openvz / lxc  => the host is the problem
df -T "$(docker info -f '{{.DockerRootDir}}')"        # nfs/cifs/fuse/zfs => data-root is the problem
```

Fix by moving Docker's data-root to a native `ext4`/`xfs` disk (`/etc/docker/daemon.json` `"data-root"`, then restart Docker), or use a KVM-based VPS rather than an OpenVZ/LXC one. See [#350](https://github.com/oblien/openship/issues/350).

---

## Users & access (self-hosted)

- **Create the first admin on the server.** Run `openship` and choose **Create first admin**, or use `openship up --non-interactive --admin-email <email>` with `OPENSHIP_ADMIN_PASSWORD` set. The same setup works for CLI-managed Compose installs. Public signup stays disabled; everyone after joins by invite.
- **Invite teammates** from **Settings → Team**. They get an accept link at your instance's URL (so the instance needs to be reachable — a public URL or your LAN).
- **Lost the admin password?** Run `openship reset-admin-password` on the box (no sign-in needed; uses the local internal token).

---

## CLI reference

### Run & manage the instance
| Command | Does |
|---|---|
| `openship up [--foreground]` | Start Openship as a service (boot + auto-restart); `--foreground` runs it attached |
| `openship up --public-url <url> [--managed-edge]` | Serve the dashboard at a public domain (+ install OpenResty/TLS with `--managed-edge`) |
| `openship stop` | Stop the service |
| `openship status [--json]` | Is it running? Resolved ports + API health |
| `openship open` | Open the dashboard in your browser |
| `openship update` | Update the CLI + bundled server to the latest release |
| `openship reset-admin-password` | Reset the local admin login on this machine (no sign-in) |
| `openship install` | Download the desktop app for this OS |
| `openship doctor` | Diagnose the CLI setup (config, context, runtime) |

### Deploy & inspect
| Command | Does |
|---|---|
| `openship init` | Link the current directory to a project (`.openship/project.json`) |
| `openship deploy` | Trigger a deployment for the current project |
| `openship logs <deploymentId> [-f] [--tail N]` | View or stream a deployment's logs (`-f` = live) |
| `openship deployment` | List / manage deployments |
| `openship project` | List / manage projects |
| `openship service` | Services within a stack |
| `openship domain` | A project's domains |

> Health + logs for the control plane itself: `openship status`, and `openship logs <openship-app-deployment-id>` streams the running instance's own logs (Openship is a real app — find its deployment id under Apps → Openship → Deployments).

### Infrastructure & admin
| Command | Does |
|---|---|
| `openship server` | Manage self-hosted SSH servers |
| `openship system` | Read / update instance settings |
| `openship mail` | Mail server setup |
| `openship backup` | Backup policies (schedules) for a project |

### Auth, config & automation
| Command | Does |
|---|---|
| `openship login` / `logout` | Authenticate with a Personal Access Token (create one in dashboard Settings) |
| `openship context` | Manage contexts — which instance the CLI talks to |
| `openship token` | Manage personal access tokens |
| `openship api <method> <path>` | Authenticated request to any API route (like `gh api`) |

Add `--json` to most read commands for scripting.

For alternate certificate authorities, EAB credentials, or a private ACME root,
see [Custom ACME certificate authorities](acme.md).

---

## Quick decision

- **Just you, private** → Desktop app.
- **Team / always-on / public / CI** → `openship up --public-url https://… --managed-edge` on a server.
- **No ops at all** → Openship Cloud.
