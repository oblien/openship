# Dashboard design

Use this guide for dashboard UI work. The dashboard uses layered surfaces, compact controls,
and a consistent type hierarchy across light, dim, and dark themes.

Use a skeleton shaped like the destination for every dashboard flow that is waiting on data or navigation.
Keep known content and controls in place during refresh. Reserve loading labels for assistive
technology, use the shared motion-safe skeleton blocks, and show errors and empty states after the read settles.
Keep action labels stable during submission and show actual background job progress once available.

## Surfaces and controls

Personal avatar URLs live in Settings → General → Profile, with a compact 36px preview
and Change action at rest. Project icon URLs open from **Project Info → ⋮ → Change icon**
in a compact dialog. Both use one shared URL editor with guidance, reset, Save and Cancel.
Save and Cancel return to the entry point; cancellation discards the draft and restores
keyboard focus. Each project has one `iconUrl`; project, app, connection
and deployment lists use the same renderer. Clearing the URL restores the catalog
logo or framework/service icon. Image URLs are displayed directly by the browser
with no referrer; the control plane does not fetch them or discover favicons.

The dashboard home uses the same Activity card for Cloud, self-hosted, and desktop,
including accounts with no projects. Keep the project and deployment counts and the
shared system-status row in the right column; attention cards retain their existing
priority. Plan selection belongs in the project/deployment flow and Plans & billing,
not a separate home-page offer or billing fetch.

Assistant settings belong in **Settings → Assistant**; event-driven flows and run
history open from **Automations** in the AI Agents right column.
Keep the conversation free of view tabs, with an AI Agents return action on the automations page.
The automation overview has one heading, shared underline tabs for Flows and Run history, and compact
clickable flow rows. Show the name, app, response mode and status; a small connected icon path previews
the four steps on wider screens. Offer trigger templates from Create automation instead of repeating
large template cards below saved flows. Put pause-all and assistant settings in the options menu.
Reuse the
agent connection dialog and MCP permission editor. Create and edit automations on
dedicated pages at `/assistant/automations/new` and `/assistant/automations/[id]/edit`,
with a back link to the list. A flow is a fixed sequence of Trigger, Investigate,
Respond and Notify. Use the shared `AutomationSteps` as four compact settings rows connected
by a subtle vertical line through the icon markers, including alongside expanded fields.
Use the same stepper in the workspace, editor and expanded chat results. Align labels and values horizontally
where space permits, and stack them on narrow screens. Selecting a row expands its fields
directly underneath, within the same surface; only one row is open at a time.
Keep the whole page scrolling naturally. Use the same `AutomationEditor` and data loader
for inline editing and dedicated creation/editing routes, with the same validation,
permissions, notification channels and consent. The steps do not support dragging,
branching or arbitrary connections. Keep Save and Cancel visible in a compact sticky
header. Preserve drafts when switching or collapsing rows and restore focus when leaving
inline edit. Keep the app and paused/enabled status on one line, without repeating trigger,
response or agent details above the rows. Editing replaces the overview and hides run history
until Save or Cancel. Avoid numbered tiles, repeated section headings and paused banners.
Each row's interactive area, hover and keyboard-focus fill spans the full card width;
clip it at the card's outer corners. Use neutral focus fill instead of an inset blue outline.
Use filled dropdowns for event, agent and response choices, with brief supporting text.
Group permissions into app recovery and repository rows with trailing checkboxes;
avoid a separate card for every permission. Avoid green in the creation flow. Offer
Create an app in the empty state and dropdown; preserve the draft while setup opens in
a new tab, then refresh app choices on return. The selected automation's workspace
shows its settings and run history, with links to existing investigation chats. Keep empty
run history as a short sentence instead of another large card.
Loading in AI Agents uses theme-token skeletons shaped like the destination: conversation,
agent list, editor fields or automation steps. Keep already loaded flow summaries visible
while inline fields load, keep Cancel available, and replace only unknown values with
placeholders. Initial loads must not replace the workspace with a centered spinner and
large loading headline. Keep existing results during refresh, show actual failures with
Retry, and respect reduced-motion preferences for skeleton animation.
Use semantic surfaces
and shared filled inputs/selects. New flows start paused, with explicit consent
beside automatic actions. Distinguish investigation, approval, action acceptance
and verified health in run history. Results and the shared action review belong in the
agent conversation, with optional existing notification channels linking to it. Keep run limits
in a disclosure, with their current values visible in the summary. Review
repository patches with their exact base commit and full proposed file contents before
approval. Publishing a branch or PR is Completed; reserve Healthy for verified app recovery.

Checking agent connections keeps the opening conversation's heading, composer and suggestions
in their final positions. Put progress in the agent control and disable sending until the
connection is known; keep drafts editable. Show connection setup only after a successful check
confirms it is needed, and show failed checks with Retry rather than treating them as disconnections.
Replies use the shared Streamdown renderer directly on the page, without a provider heading.
Use its incomplete Markdown handling for streamed and interrupted replies. Mark only the current
part as streaming so copy becomes available when it settles. Use Shiki highlighting in both light
and dark/dim themes, compact code-copy controls, and the shared icon catalog. Keep code and wide
tables within horizontally scrolling surfaces. Code-copy controls copy only code; response
copy includes the reply's Markdown, never tool output or internal automation metadata. Keep raw HTML
and model-supplied image loads disabled; allow only web, mail and relative navigation links.
Tool activity stays compact, with accurate pending/error states and private details in the existing dialog.

Use semantic classes from [theme.css](../apps/dashboard/src/styles/theme.css). The nested-card
rules in [globals.css](../apps/dashboard/src/app/globals.css) supply the theme-specific layering.
Keep palette definitions there instead of introducing page-specific colors.
Feature and empty-state artwork follows the approved [product illustration
style](illustrations.md): flat rounded shapes, neutral foreground layers,
clear negative space and small warm accents. Reuse `FeatureIllustration` from
`@repo/ui/illustrations` for approved compact artwork. The linked guide owns
its geometry, theme variables, sizing and HTML review catalog; the surrounding
page continues to use this guide's surfaces and typography. In the dashboard,
`theme.css` binds the artwork's foreground and accent to the active appearance
tokens, including personal themes and appearance previews. Billing, onboarding and empty-state artwork use
`illustration-color`: light-mode shapes use softened neutral title ink, with the
appearance accent only in small details. Never tint the main silhouette with the
accent color. The home welcome uses
`illustration-soft` to keep its light-mode gray layers. Other artwork retains its
original palette; dim and dark keep their existing treatment. Adjust these shared
palettes rather than adding opacity to whole illustrations or page-specific colors.
Use 56–64 px artwork
beside plan names and 80 px for onboarding and empty states, without an extra icon
tile. Use the shared calendar for Jobs, snapshots for Backups, server racks for Servers and Clusters,
the connected shield for Private networks, and `deploy-anywhere` for the disconnected
Openship Cloud card. Projects, deployments, Actions, monitoring,
and repository/folder import use the same compact artwork and palette. Keep metrics,
progress rings, navigation, controls and provider logos as utility icons or their original
artwork. Monitoring uses the chart for an empty incident
feed, the calendar for empty history, and a utility search icon for filtered results.
Empty lists do not imply a health verdict; avoid success badges or checkmarks. Keep status colors
in semantic status components and avoid large colored illustration surfaces,
perspective, material shading or decorative glows.

| Element           | Treatment                                                                                         |
| ----------------- | ------------------------------------------------------------------------------------------------- |
| Page              | `bg-background`, using `PageContainer`                                                            |
| Section card      | `rounded-2xl bg-card p-5`, no decorative outline                                                  |
| Nested route card | `rounded-xl bg-card p-4`, no decorative outline                                                   |
| Text input        | Shared `Input` with `variant="filled"`; recessed `bg-background`                                  |
| Form dropdown     | Shared `CustomSelect` with `variant="filled"` and `triggerClassName="bg-muted/60 hover:bg-muted"` |
| Supporting text   | `text-muted-foreground`                                                                           |
| Disclosure        | `DisclosureSummary` inside native `<details>`, shared chevron and visible keyboard focus             |

Use [HintPopover](../apps/dashboard/src/components/ui/HintPopover.tsx) for short explanations
on labels and service counts. Hover or focus the label to preview, then press to keep it open.
Keep the hint button separate from the card link and use plain text for read-only details.
Wrap related hints in `HintGroup` to show one at a time.

Use `DisclosureSummary` for new expandable guidance and technical details. Its chevron
comes from the icon catalog, follows only its own parent’s open state, and respects
reduced motion. Native `<details>` keeps keyboard interaction and initial/controlled
open state. Avoid browser marker triangles and extra button wrappers inside the summary.

Nested `bg-card` surfaces adapt through the shared CSS: light uses a subtle gray fill, while
dim and dark lift the inner surface. Form dropdowns use a lighter surface than text inputs;
the trigger override above is intentional because `filled` alone uses the input background.

Keep visible keyboard focus, error indicators, meaningful selection outlines, and useful dividers.
Runtime version, build image, and runtime image selection belong in a visible **Runtime** section of the
existing deploy wizard. Use the shared filled dropdown and inputs. Derive supported versions and
managed image defaults from the stack's runtime policy; show incompatible custom overrides inline.
Blank resets an image override. Unsupported destinations explain which source or server owns the
runtime, and saved overrides remain visible so users can clear them. Static Docker builds show
only the build image. Do not repeat these fields under Advanced. The saved project Configuration
form reuses these same fields inline, with a separate save action.
Apps & Services lists the primary app from the start. Adding infrastructure keeps
its identity, route and detail tabs. App Settings owns build and runtime configuration;
project Settings always owns shared environment, resource limits and build-cache policy.
Workload Environment edits inline through the shared environment panel. For a single app,
Project Settings links to its Environment tab, like the app Settings shortcut. Projects with
companion services open the shared-variable editor; service overrides retain their source review. Saving never
deploys implicitly. App and service Domains show their own routes; routing policy and
route rules stay in project Domains. Keep these owners stable as services are added.
Build-location choices and summaries describe execution, independently of source cloning.
Keep local building in the destination's advanced controls only when the runtime supports it.
Remote Docker, static sandbox, service, managed Cloud and cluster builds name their build
destination; a stale local-build preference must not advertise work on Desktop. Preserve the
separate clone-location choice and existing source behavior when hiding unavailable builds.
After routing is published, show **Live · Verifying** with Open site and Open project
available while final startup checks continue. Without a published destination, show
**Verifying**. Reserve Ready for the settled outcome; keep Stop available during verification.
Image updates belong in the existing project and service Redeploy dropdown. Reuse the same
**Refresh images & redeploy** and **Check image updates** actions for every stack, including
prebuilt image services. Refresh preserves configured versions and digest pins. Image drift uses
the existing compact recommendation notice and direct redeploy action; unknown baselines are never
reported current. Record image identities in deployment metadata without executing interpreter
probes. Cache clearing only clears cache; it never schedules a future runtime update. Restart and
environment refresh do not imply an image update or automatic security coverage.
Repository-owned image changes use the shared **Propose image update** editor in saved
project/service settings and security review. For repository-backed Compose projects, open it
from the Project Info options menu; do not place a standalone button between settings cards.
Start from the saved project source and reuse the repository file browser when choosing
another file. Keep the next action in the dialog footer and focus the diff when it opens.
Show the branch,
exact source commit and a diff before **Create draft PR**; edits invalidate that review. The editor
changes one literal Dockerfile `FROM` or Compose `image` reference, preserving the source formatting.
Variables, inherited images and custom Dockerfile syntax link to the source for manual editing.
Creating a PR never changes the running deployment or clears an advisory. Reset private source and
pending reviews when the account, workspace or project changes.
Check source publication access when the editor opens. Show workspace grant failures separately
from GitHub connection failures. Link the latter to the existing Git settings in a new tab to
preserve the draft, with **Check access again** on return. Keep publication disabled while access
is missing. If GitHub refuses the PR after creating the branch, link to the existing branch instead
of submitting the same publication again.
Runtime security advisories appear in **Monitoring → Open**. The red Monitoring navigation
count includes actionable issues and each affected app or server once, including in the collapsed sidebar. **Review affected apps** opens a shared dialog; do not repeat notices in
project Deployments or service panels. Group evidence and actions by affected app
inside the dialog. The compact banner names only the apps and services affected by its
advisory, with observed runtime versions. Confirmed findings display the signed
severity; a High finding must not be labeled Critical. Low-priority manual reviews
with only possible applicability use an informational **Review required** notice,
with applicability explicitly unverified. Preserve the signed severity in the
underlying finding; do not treat the runtime version as proof of application behavior
or let a review outrank a confirmed vulnerability. Generated single-app Node and Bun
runtime fixes show **Apply security patch**, the current and target versions and
the proposed images. Explain that the saved choice also applies to future deploys;
for Bun, explain that it overrides repository toolchain version pins. Submit the
review identity with the action so changed settings require another review. Keep
ordinary image refresh labeled separately. High and Critical advisories
retain their warning priority even if they need manual review. Monitoring → Security retains
active findings independently of banner dismissal and reuses the same review component
and cached overview.
The banner settings menu can hide runtime security banners, including critical ones,
for the current browser/account/workspace. Settings → Notifications restores them.
Keep this visibility choice separate from security checks, notification delivery and
per-project automatic-refresh consent. Operator maintenance notices stay independent.
Monitoring shows verified workload-security notices in all deployment modes. Desktop and
self-hosted instances show installation updates and operator announcements in the dashboard header.
When the signed advisory has no patched release in the observed runtime's major,
show the required version-change guidance and open the existing saved deployment
configuration. Do not offer another image refresh as a fix or silently upgrade a major.
Keep detailed guidance and automatic-update settings in disclosures; show unknown/stale
coverage and inspection time without claiming a complete vulnerability scan.
Reading the Monitoring notice aggregates current observations without container exec;
new/changed rules are inspected by the bounded background job.
Automatic security refresh is an explicit, off-by-default project switch with
its limited scope explained beside it. Keep per-channel security alert controls
in Settings → Notifications. Runtime security checks may use cached, bounded
version probes inside isolated containers. Workspace owners and admins can pause
runtime advisory checks with the separate saved setting in Settings → Notifications.
Monitoring must show checks disabled rather than a clean result; banner visibility
remains a separate browser preference. Pausing checks also pauses automatic security refreshes.
Security refresh actions retain a durable deployment receipt. Hide only the finding's
banner while its update is running or awaiting deployment actions; retain its progress
in the shared review and Monitoring. Restore the warning with an explicit failure if
the deployment fails or the promoted runtime remains affected. An unchanged prebuilt
image is not a remediation: explain that a patched version must be configured instead
of redeploying the same digest. Opening review alone never resolves a finding.
Manual advisories show their guidance immediately, grouped once per advisory with
all affected services. Keep each service’s confidence, update progress and blockers
when grouping; do not use the first service as the state for the entire advisory.
Offer the existing saved configuration and a scoped **Fix
with AI** handoff. The handoff prepares an editable request with project/advisory
identifiers only; security handoffs remain editable and never stage automatic
submission, including after connection setup. Navigation never grants access. Keep these
findings visible after an image update when no version-only fix is known.
Keep **Check again** beside the last
inspection time; it refreshes evidence without deploying. Image drift checks remain receipt-based.
Host notices share that banner and review, linking to **Servers → Runs**. Monitoring's
Security view shows workspace-local scan state and the default-on checks policy.
Opening either view reads cached observations; it must not execute host commands.
Runs shows the exact reviewed package versions, interruption guidance, bounded output
and verification outcome. Use the shared job run output viewer with persisted steps,
resumable events and the shared terminal. A dropped log connection is a connection
error, not a failed patch. Keep patch installation and kernel reboot as separate
explicit reviews. Apply remains on the server and never opens project Deployments.
Keep saved run history and logs available to server admins when host execution is
disabled or the connection needs repair; only execution controls become unavailable.
Failed checks retain known warnings and show stale or unavailable coverage. Reset
pending review and run state when the account, workspace or server changes.
The failed deployment page offers **Retry deployment** only when the server reports a retained
completed image. It replays that attempt's saved configuration with no build or replacement image
pull. Keep ordinary **Redeploy** available for a new build. Routing-only warnings use the existing
Domains retry action; do not turn those into image rebuilds.
Borderless cards do not remove those functional indicators. Menus should use the shared dropdown
component's existing positioning, keyboard behavior, and menu surface.

Reuse [Input](../apps/dashboard/src/components/ui/input.tsx),
[CustomSelect](../apps/dashboard/src/components/ui/CustomSelect.tsx), and
[Button](../apps/dashboard/src/components/ui/button.tsx) instead of copying their implementations.

## Actions

Actions reuses the shared topology canvas, server selector, page layout and filled
controls. Keep workflow configuration, runner setup and execution history in one
module. Jobs schedules commands or invokes a saved workflow; workflow jobs link to
the original Actions run and its logs. Draw one node
per logical workflow job, with matrix executions in the selectable job list.
Show persisted step state and resumable logs together. GitHub mode uses the same
step presentation, with a direct link to live GitHub logs and completed logs in
Openship. Preserve GitHub-owned Checks instead of publishing duplicate status. Refreshing or switching
views must not discard a running job's state. Only confirm cancellation after the
worker stops, and show cleanup while its destination remains occupied.
Expected cancellation uses its status badge; keep engine cancellation details in
the logs rather than displaying them as a second error alert.

Run details defaults to a collapsible job-and-step list beside the selected log.
Keep each job's expansion independent, and share selection and one resumable log
loader with the optional Topology view. Store the selected job, step and view in
the URL so refresh restores them. Topology reuses the editor's Arrange, fit/zoom
and Expand all / Collapse all controls. Pack disconnected jobs across the available
space; preserve dependency columns and arrows. A single job shows its connected
step cards immediately. Keep the log beside the graph on wide screens and stack
the navigation above it on narrow screens. GitHub's completed log is supplied for
the whole job; label that scope when a step is selected instead of inventing step
boundaries. Independent step logs use their recorded step IDs.
Queued and waiting states use the same yellow, motion-safe loading indicator as
active jobs, while keeping their distinct status labels. Run approval lives in the
third **Approvals** tab with a yellow attention icon when review is needed; never
place an approval card above the run workspace. Keep the current job, step and log
cursor mounted while reviewing access. Refreshing restores the tab, and an approved,
cancelled or finished attempt cannot retain an actionable approval card.

Key remote data by instance, user and organization. Clear private results on a
scope switch while loading the new scope; stale requests must not populate it.
Preserve already loaded logs while polling. Surface capability mismatches beside
the selected destination instead of offering runtimes that cannot execute there.
Native-runner setup explicitly describes access as the connected server user.
Cloud Actions funding is separate from application-server billing and must remain
clearly scoped in the UI.
Actions page titles match Projects: 24px, medium weight, and explicit foreground
color. Use the normal 340px sidebar on the Actions home page, with a themed SVG
workflow illustration for empty workflows, runners and run history. The sidebar
guides first use through runner, workflow and first run, based on the loaded
records; after a run exists, show the current overview and latest run. Keep Cloud
funding and Desktop availability guidance in that column. Use the same loaded
data for the list and guidance, and keep fetch failures distinct from empty
accounts. Stack the sidebar below the list on narrow containers.
Use the same workflow editor from Actions, Project → Actions and the deployment
wizard. The dialog uses the available viewport, with a persistent canvas on the left
and a scrollable 400–420px inspector on the right. Topology is the default; List and YAML
are peer views of the same draft. Source and Run settings stay in the inspector.
Use the shared canvas skeleton with compact workflow nodes while editor data,
repository discovery or the canvas code loads. Keep the current graph visible
while validating edits. An empty canvas starts with one actionable workflow node;
reserve the large illustration for the Actions home empty state.
In Topology, selecting a job or dependency replaces those controls with its editor.
In List, expand jobs and edit steps independently on the left; keep workflow controls
on the right. Reuse the same job-and-step editor in both locations without rendering
a duplicate. Job settings open by default when selecting a topology node and remain
a compact disclosure in List. Expanded steps stay in shared state across views;
opening an item never closes another. Keep Save
visible beneath the inspector. Stack the canvas and controls on narrow screens.
Use the shared PNG `play-circle` icon for Actions in navigation, workflow cards and
the editor. The large editor uses the shared modal's translucent frosted surface;
its inspector uses `bg-popover/60` with backdrop blur. Apply translucency to surfaces,
not text or controls; keep filled fields distinct using the theme's background and
foreground tokens. Workflow nodes are compact neutral rows with a status icon,
job name and runner label, without service-card footers. A muted info accent on the
draft's play icon and selected outline gives identity without tinting the node fill.
They reuse the shared canvas with their own node renderer and compact layout dimensions.
A job expands into separate step cards below its compact job node, without an enclosing
box. Choose the grid columns from the available canvas width and height, reserving space
for neighboring jobs through the shared layout. A single-job workflow shows its steps
immediately; the editor toolbar offers Expand all / Collapse all for larger workflows.
Directional arrows follow YAML execution order across each row and down to the next;
job dependencies remain connected to the job. Selecting a step node reveals its
shared step editor. Each card remains independently movable and each job can still
expand independently. Reflow when the canvas size changes; preserve manual positions
while editing fields or selecting nodes.
The List view is a vertical job outline with expandable steps and explicit dependency
labels; its rail does not imply execution order or completed progress. Reserve other
color for run status, errors and repository differences; plus buttons, sections and
configuration icons stay neutral. The canvas owns its required styles so direct navigation is
consistent with navigation from a project.
Node, step, connection and trigger edits update the original YAML while preserving
unrelated fields and comments. Reject dependency cycles and dangling job-output
references; undo/redo affects the same draft across views. Review repository changes
before committing, using the reviewed file SHA. Repository discovery selects the
integration from the file path; do not expose engine-selection tabs. Files in
`.github/workflows` use GitHub's scheduler and the selected Openship runners;
standalone YAML and `.openship/workflows` use the independent controller.
Repository preview and saving follow the same rule, including existing drafts.
GitHub workflows always commit changed YAML,
use repository-managed credentials/storage, and explain the explicit
`self-hosted, openship` routing labels and repository-wide runner trust. Independent
workflows offer Automatic repository updates or Review first; the latter stores the existing inline YAML snapshot and continues
using it until an explicit review and save. Loading a newer repository file must not
overwrite that snapshot or an edited draft. No second sync engine or runner path is
needed. Keep variables, secrets and artifact storage in one disclosure. The wizard
preserves deployment fields while the editor is open and links selected workflows
when the project is saved.
Repository setup offers a compact file checklist with Select all. Keep a separate
draft and undo history for each file while previewing them on the same canvas.
Keep repository entry, the picker and refresh on one row, with icon buttons
and accessible labels; branch/tag selection follows underneath.
Below repository entry, offer a direct **Use a custom workflow instead** shortcut to
Standalone. Initialize new workflow names from their validated YAML, preserving
explicit edits and cleared names. A blocked Continue or Save action has a compact
inline requirements list above it; each actionable requirement opens the relevant
settings or YAML editor. Keep validation-in-progress distinct from an invalid draft,
and use the neutral workflow icon for canvas guidance, without a brand logo.
Runner destinations, enabled state and project links apply to the selected files;
trigger edits belong to the previewed file. Review every changed file before a
repository commit. Import files and links in one transaction; a retry reuses saved
workflows and preserves their configuration.
Keep the active workflow file visible beside its trigger controls, with a compact
file selector for a batch. Switching files updates the canvas and trigger editor together;
never present an unloaded file as having another file's conditions. Show branch, path,
tag and event-type filters in collapsed trigger rows so their scope is visible immediately.
Run settings uses compact trigger rows with shared switches and expandable controls.
Branches, paths, tags and event types use filled add/remove chips; keep commas inside
glob patterns literal. Include/exclude choices replace the opposite YAML filter.
Schedules have individual UTC inputs, and additional YAML-only events remain visible.
Keep the Workflow / Run settings / Access / Checks tabs and save action visible while the inspector scrolls.
Project and deployment entry points keep their project association implicit; the generic
editor puts additional project links in a closed disclosure and preserves links when untouched.
Run settings leads with the required runner destination. Selecting an empty runner field
opens the shared runner form in a modal; saving returns to the same workflow draft and selects
the new runner. Existing runners use a compact picker. Its rows, selected value and runner
cards share an execution summary: OS, Docker/native mode and verified native/emulated CPU
architectures. Do not infer capabilities from custom labels. Put the host OS/version,
default image, resource limits and routing labels in a closed details disclosure; opening
details must not change selection. Keep unverified and failed probes visible.
Cloud funding opens the shared budget
in a dialog; only hosted payment opens separately so the draft survives.
Access replaces the blanket runner-consent checkbox with a policy: who may run,
whether each run needs approval, and whether fork pull requests may use disposable
Cloud runners. Default to the connected account, approval for each run and forks blocked.
Keep the policy when changing selected files or runners; reset it when changing repositories.
Use verified GitHub account identities for selected users. Keep GitHub protection settings
one link away and explain that those protections still apply alongside Openship approval.
Run approval shows the commit, attempt, requester and destinations before execution.
Missing destination details remain retryable; readers see who can approve instead of a
button they cannot use. After a rejected approval, refresh the run so an old review cannot
remain actionable. Blocked access links back to workflow settings.
Checks shows the connected GitHub identity, selected repository and verified reporting
availability in a compact row. Keep account connection distinct from repository permission;
show a direct Connect, Review access or Retry action instead of assuming automatic reporting.
Use the existing GitHub connection controls in a dialog without discarding the workflow draft.
Notification channels are added and verified in an inline dialog using the shared Settings
form. Show a single Add channel action, use the created channel only after verification,
and keep optional outcome choices compact. Do not send users to another page to finish setup.
Account-wide subscriptions and workflow choices share one durable delivery identity per run
and channel; changing notification choices affects future runs, not runs already in progress.
Project Actions owns one deployment policy: Manual, Push, or After required Actions
pass. Its Workflows, Runs and Deployment automation tabs keep the existing project
sidebar; do not add a second settings rail inside the project content column.
Open workflow creation in the same full-width setup dialog used by the deployment
wizard. Show the persisted pending request, exact commit and retry/cancel controls
alongside workflow runs. Required checks cover every push to the project branch;
optional workflows can filter paths. Keep policy failures visible and retryable,
and never start the wizard's deployment before saving its selected rules.
Use **Actions → Budget** for live usage rates, estimated VM minutes, provider
balance and deposit history. Keep the comparison beside a standard 340px funding
column. State that estimates assume full CPU and RAM before transfer or disk I/O;
CPU time, measured memory and transfer consume one balance. Never imply guaranteed
minutes or a separate included transfer allowance. Payment returns reconcile the
saved purchase, then distinguish confirmed funds from runner setup. Preserve page
state and show an unavailable balance as unknown, not zero. Connected Macs default
to native execution and clear incompatible labels when the destination changes.
In Cloud, Add runner opens the capability form directly with the shared Cloud space
picker. It uses the space's existing capacity and billing; do not add a server-purchase
or temporary-VM choice before the form. Self-hosted setup offers an existing server
or the shared managed-server acquisition flow, returning to the same capability form.
Temporary Cloud profiles and their funding remain in the existing runner list and
Budget dialog. Preserve the workflow draft and distinguish failed reads from empty
results. Explicit per-job capacity limits remain optional.
The capability form starts with the shared server picker and a compact environment summary.
Browse catalog opens visual Ubuntu, native macOS/Linux and custom-image presets using
the shared logos and option cards. Only offer presets compatible with the inspected
server. Presets fill the existing runner configuration and keep resource limits; new
connected runners get OS/architecture labels from the capability probe, without implicit
Ubuntu-version aliases. Preserve saved runner labels during inspection. Presets
do not create another execution path. Keep image, labels and resource overrides under
Advanced settings, with the current configuration and matched labels in the sidebar.
Retain saved runner settings on inspection, and make missing-tool checks retryable.
The default environment is a convenience, not a limit on job images. Job settings
can choose a Linux container image and one CPU architecture using standard YAML.
Show verified native/emulated architecture badges on container runners. Offer explicit
CPU emulation setup only for a Docker-capable server; keep the destination locked while
it runs and recheck capabilities before displaying the result. Native Macs continue to
use their installed tools and physical CPU.

## Layout and density

The Library's **Import existing project** flow has a direct route at
`/library/migrate`. Use `?from=railway`, `?from=vercel`, or `?from=server` to
select a source; unknown hints open the source chooser. Public migration actions
use the same route and preserve it through sign-in. The shared Library layout
keeps the existing wizard mounted when browsing its other tabs. Opening a link
only selects the source; connection, destination, review and import confirmation
remain in the existing flow.

Settings uses one navigation card without a separate account/Settings identity card.
Settings → Git and New Project → Repositories share the Git provider switch. The compact connection card uses a single row of flexible tabs with marks beside their labels. On narrow cards, keep the labels and hide the marks. Show Connected with the shared `ServiceStatusIndicator` ring and muted text. Group Gitea and workspace-owned GitHub Apps under Self-hosted and offer a folder import for other Git servers. Repository-specific pickers use the actual provider name. Use the unboxed `terminal-prompt` glyph for CLI sign-in. The repository
picker opens settings for its selected provider. Connections groups registry, DNS and migration
providers. Legacy Credentials and DNS URLs still open Connections, and GitLab bookmarks open Git.
In Git settings, place the provider switch above the account list and Add connection in the
list header when multiple saved credentials are supported. Keep the verification result beside
the account name and show errors inline. Keep the title and description of clone credentials
and self-hosted GitHub Apps visible when their editors are collapsed or expanded.
Only offer methods available on this instance.
Show provider logos, a short description and Add in compact rows, with the shared
credential editor expanding inline. Omit repeated "none added" messages and outlined
cards around each provider. Saved accounts retain their status and management actions.
Connections uses the standard `SettingsSection` key icon tile to match other Settings headers;
provider rows keep their original logos and controls.
The account’s More menu holds verification, editing and disconnection. Confirm disconnection
in a named dialog and show any provider dependency error there. Use the same service icon
for a permission, its provider sidebar entry and its linked resources. These icons share
the orange tile used in Build Preferences. Keep Account permissions collapsed on the
provider overview and expand it when the account is opened for management in Settings. Keep the recorded
access beside each permission on wide screens and beneath its label on narrow screens.

Backups with no destinations uses one illustrated setup prompt and Add Destination
action. Omit the zero-value summary and a confirmed-empty history panel. Continue
loading history through the existing reader: retained runs and read errors stay
visible even after the last destination is removed. Configured destinations keep
their storage summary, history, verification and restore actions.

Project navigation groups metrics, runtime/request logs and available Health views
under **Monitoring & Logs**. Runtime-health attention on project cards opens the existing
Health view and clears from the same incident state when a workload recovers;
a successful deployment remains a successful deployment. Reuse the shared project section tabs above the content
on desktop and mobile. Keep existing section URLs so saved links and log shortcuts
open the same view, and show Health only where the project already supports it.
Read the selected project tab and nested service from the current URL. Project
refreshes must preserve the current view. Desktop and mobile use the same links.

GitHub deployment reporting uses the same compact settings card in Project → Source
and the shared deploy wizard. Lead with one enabled toggle and a short description;
keep overall/per-service selection and failure-detail sharing under Customize checks.
Retain selections when reporting is disabled, a branch is rescanned, or the wizard is
reopened. Delivery failures belong beside these preferences, with the GitHub connection
link, and must not replace deployment status or appear as a build failure.

Monitoring includes a Notifications tab for account-owned channels, organization
alert preferences, and personal delivery history. Settings keeps the same shared
editor for existing links. Show enabled and verified states separately: a paused
or unverified destination is not ready to deliver. Verification sends a real test
only after an explicit click. Keep recent delivery outcomes distinct from incident
health; reading history never marks messages seen or retries an external send.
Private drafts and delivery results reset on account, organization, and instance
changes. Load errors must not look like an account with no channels.
Read preferences and organization defaults together. A failed defaults read must
show an error and Retry, never editable empty defaults. Preserve a previous
successful snapshot on refresh failure, with preference controls disabled until
a successful retry.

Alert preferences keep both switches at the start of the controls row and only the channel
picker at the end, wrapping on narrow screens. A header search button reveals a local filter over alert names
and descriptions within the selected category tab; closing it clears the filter. Channel
cards keep Edit and Delete in a top-end More menu, while Send test sits at the end of its row.
Notifications has inline Channels & alerts and Delivery history tabs. Load history only when
opened, use server-backed newest-first pagination, and retain channel drafts when changing
tabs. Refresh returns to the latest page; browsing history never acknowledges deliveries.

Global deployment history lives in Monitoring’s final Deployments tab. Lead with server-side
7/30/90-day outcome totals, a daily chart and a project breakdown, followed by the history.
Project and search filters scope both; status filters drill into the history without changing
the summary denominator. Use UTC calendar days and label the retained-history scope. Exclude
cancellations and unfinished attempts from success rate; count queued attempts as in progress.
Each project retains its own history.
Old `/deployments` links redirect to Monitoring while preserving filters.

On the draft project page, show status next to the project name. Keep the saved source,
destination, Edit settings and Review & deploy together. Open the saved wizard directly
for both actions. Show actual deployment attempts and the shared AWS service summary
when available. Avoid empty history and links to live settings before the first deploy.

Deployment setup opens in Step by step view. Keep the destination picker, configuration,
routing, environment, and final review in one draft. Show service-owned fields with
their service. The right column starts with a full-width view switcher. Center each
option in its half of the card. Place the step list in a separate card below.
Put navigation buttons directly beneath the step list, followed by supporting
details such as the repository and branch on Configuration. Destination shows Next.
Size each row for a label and one summary line. Vertically center the visible
text beside its step icon. Connect adjacent icons with a thin vertical line that
stops 4 px short of each circle.
Completed steps show a checkmark, with a stronger line up to the current step.
On narrow screens the column sits below the editor.
Full form exposes the same controls and submit action.
Editing saved settings or reviewing a changed Compose file opens on Configuration.
During the initial scan, keep the same view switcher usable and carry the selection
into the loaded draft. Match the opening step and its navigation in Step by step.
In Full form, show the stacked fields, source card, action and summary placeholders.
Keep the source loading status accessible without adding a banner above the columns.

Compose Configuration uses a summary card followed by one card per service for
both server and managed deployments. Keep the image, ports and visibility with
the service name. Lead with what a choice does and show the AWS product in
secondary text. Group related explanations with `HintGroup` and `HintPopover`.
Show recommendations only inside the run mode and service type menus, using the
draft defaults. Hide recommendations for locked placements. Keep data migration
warnings visible when connection details are collapsed.

Start Compose Routing with a heading and a short explanation of public and private
access above the service cards. Compose Routing and multi-domain editors use the
compact version of the shared DNS provider picker. Keep full provider cards for a
single standalone route. AWS Compose drafts keep the account and region they were
saved with. Keep public HTTPS switches, ports, paths and health checks editable for
existing always-running services. Group jobs, schedules and data services in one
internal list. For a deployed stack, open the inline editor in Domains & Routes
from both the sidebar and the service inspector. Reuse the wizard's port, path
and health check fields. Let people move a route with the Destination selector.
Distinguish saved routes from live traffic, show progress on the card and ask for
confirmation before creating the first public address or withdrawing the last.
Use the same hosted domain picker for the wizard and live projects. Keep
certificate selection inside manual DNS setup. Keep the current production
address while verification runs. A shared custom domain can become primary.
Use the same domain cards and route menu for server and hosted projects.
Show the mapped service, status and HTTPS state. Keep background verification
progress and retry on the affected card. Open its timestamped events in the shared
log viewer. Keep provider diagnostics and database parameters out of card labels.
For CloudFront, Remove route blocks direct visits to the included address once
a shared custom primary is ready. Allow queuing removal during managed verification.
Keep the DNS target in the custom domain’s records and offer Restore default address
above the list. Service ports and paths stay in the route editor.

One project load balancer serves all public apps behind CloudFront. Explain that
shared cost on first publication. Follow routing progress across tabs until the
project reports its live address or an error. Undeployed drafts open the wizard's
Routing step.

Open managed services from the resource list using the shared workload header.
Offer on-demand inspection through Topology. Show logs and environment controls
for tasks, and a routing tab for always-running services. Keep Rollback history
collapsed in Settings until requested.

Environment shows the shared editor first, then one card per service with its icon,
variable count and missing values. Only the editor reveals values. Use `EnvironmentEditorModal`
for shared, service and migration variables. Keep the same width for empty and
populated editors, up to 760 px within the viewport gutters. In project settings,
put shared and per-service scopes in the modal header. Keep save actions visible
at the bottom and protect unsaved edits when switching scopes or closing.

Compose source review groups edits by service. Show changed settings individually.
For environment variables and build arguments, show the key and change status once
with a lock. Keep values hidden. Show the volume notice only for removed services.

For server Compose deployments, place the Deploy Checklist in the main column
below the Review summary or at the end of Full form. Use two columns for the
checks when space allows and list public domains below them.

Beside the deployment logs, keep AWS Compose details to the destination, region,
builder, timings and one View resources row. Show the service count and up to
three distinct product logos. Open the same resource list used in Review in a
scrollable dialog with service sizing, storage, routes and published links.

In AWS Compose Review, keep List and Topology in the resources header. The preview
uses the same delivery graph and canvas as the project, with planned resources,
read-only relationships and no saved layout. Keep the monthly estimate in its own
card. Offer the EC2 comparison beside the total before the itemized charges for new
stacks. Distinguish the managed stack from a single example server and show what
each estimate includes. Place the account approval directly below Deploy or
Save changes in the sidebar in both views. Keep build and registry details
in the Build machine hint.

When redeploy detects changed Compose source, use the shared wide review modal
with a scrollable field diff grouped by added, changed, and removed services. Keep
the actions visible below the diff. Apply & deploy retries the original operation
against the exact reviewed source revision; a newer revision requires fresh review.
Mask secret values on the server and preserve saved overrides through the existing
Compose reconciliation. Configure remains an alternative that opens the existing
wizard with fresh source and saved settings/destination; cancel performs no
synchronization. Older APIs without a review token retain Configure. Retire removed services through normal deployment
cleanup while preserving their persistent data and deployment history.
Deploy asks for DNS setup only for newly selected custom hostnames or a changed
destination. Existing hostnames on the same deployed destination continue directly;
adding only a www hostname asks for that hostname alone.

External Docker migration cutover distinguishes finishing without touching originals,
keeping and restarting originals, and removing originals. Never infer a retention
decision from a project deletion request. Parked migrations explain how to finish
or resume them before deletion; they are not presented as cancellation timeouts.

Instance relocation has one entry in **Settings → Instance → Instance location**. Keep moving
the control plane, connecting a Desktop, and backup/archive recovery distinct. Reuse the
shared server selector and option cards for API-only versus API + dashboard. Show progress
and recovery in the same card; do not add another direct-transfer or Team migration wizard.
During server preparation, View deployment opens the saved build view. Hide that action
while the source is fenced for transfer, when ordinary deployment reads are unavailable.
Keep **Connect to an existing instance** and **Move to a server** visible on Desktop.
A connected Desktop shows **Reconnect** and **Move back to Desktop**. An active server
shows **Connect a Desktop**, **Move to another server**, and **Move to Desktop**.
Reserve More options for receiving an instance, returning to the local instance, and
previous-server recovery; do not repeat visible actions in that menu. Stack the shared
buttons on narrow containers. Distinguish connection, move, and receive codes by name,
and show where to generate and paste each one. Receiving offers explicit choices to
paste a move code or create a receive code; never interpret a blank field as consent
to generate a code. Changing the destination or receive method requires fresh consent.
Choose the destination before asking a fresh Desktop user to create an account. Keep that
account form inside the same dialog, retain the server and address, and return to explicit
move confirmation after account setup. Team and push-to-deploy prerequisites link directly
to this flow; a link opens setup only. Use the API's reachability state, so an already-public
instance can enable those features without moving. Show pairing on hosted or connected
instances, and explain that its one-time code connects the person's own Desktop as that user.
A reconnecting Desktop retains its trusted local UI and names the remote instance at sign-in.
The connection dialog starts with one **Instance URL** input, followed by the instance's
existing sign-in or invitation screen. Accept its public dashboard or API-only address;
do not ask users to find a proxy path. Keep one-time account pairing behind a separate
**Use a connection code** action. Connecting never creates a team membership or moves data.
Team invitations offer **Email** and **Copy link**, using the same invitation and role/grant
controls. Email uses the instance's configured delivery capability; link delivery needs no
mail service. Show the link immediately after creation and keep copy/revoke in the pending
list. Shared links use the active instance's public address, including from Desktop.
Recipients sign in or create their own invited account, then enter the accepted organization.
Self-hosted invitation pages offer **Open in Desktop** and a copyable invitation URL. The
app opens its existing connection dialog with that address; it never switches instances or
accepts membership on link launch. Show the instance before connecting, then the inviter,
workspace and offered role on the normal invitation screen. Opening a second invitation on
the same instance preserves the current sign-in. Keep a manual URL fallback visible if the
OS handler or clipboard is unavailable, and offer account switching for a mismatched email.
Desktop queues a later link while a confirmation is open. Its trusted local UI remains loaded;
an external instance never receives Electron's native bridge.
The location card leads with the current computer or server and one contextual action:
move from Desktop, connect a Desktop to an active server, or receive an instance on a retired
server. Put secondary connection and transfer tools in the shared More options menu. Use
plain action labels that distinguish connecting a device from moving instance data. Keep
the summary and actions in one compact row when they fit, stacking them on narrow containers;
do not repeat the location as a separate control-mode badge or a row of competing buttons.
When moving back to Desktop, load portability requirements from the authenticated remote
instance. Reuse the source-host server picker and confirmation; the Desktop's old local
records must not decide which remote host needs an SSH connection. Keep a failed source
check retryable before starting the move.

- Use [PageContainer](../apps/dashboard/src/components/ui/PageContainer.tsx) for its existing
  1600px page limit and responsive padding. Avoid a second page-width cap inside it.
  Keep its default top padding for page headings, including Billing.
- Project and deployment configuration pages use a 340px action sidebar when there is room,
  then stack on smaller containers. Catalog installs keep their destination and action together.
  Source deployments use the same destination summary above configuration and target-settings
  screen in Cloud and self-hosted mode; do not add a separate destination panel to the sidebar.
- Project navigation places Monitoring & Logs before Actions. Keep the Monitoring, Logs and
  Health section tabs underlined; use the shared compact filled tabs for log-source selection
  inside Logs. Hide that inner selector when only request logs are available.
- Single-app deployment progress uses 32px phase markers with 18–20px glyphs. Keep the
  connectors centered and separated from each marker by the card-colored ring, with the
  current phase and step count underneath.
- Completed service startup warnings offer a read-only health recheck and a logs link.
  Briefly follow starting healthchecks on the visible page; failed reads expose retry.
  Only a reported healthy result for the same active deployment resolves the startup
  advisory. Preserve its original warning as history and leave unrelated warnings intact.
- A host-port conflict uses the shared deployment decision dialog. When the API offers a
  verified alternative, show its exact port as the primary action and explain that choosing
  it keeps the existing service running. Keep stop actions explicitly destructive; a changed
  suggestion requires a new choice. Reuse the same prompt after refresh.
- Connected and managed destinations use the same searchable server rows; managed rows show
  project count and purchased capacity in place of an SSH address. Keep the add-server action
  inside the multi-server menu and beside the single-server summary.
- **Plans & billing** is one sidebar entry for Cloud spaces and server-management
  subscriptions. Bare `/billing` shows one card per owned Cloud space, a purchased
  Manage subscription card, and an **Add plan** card. Show each product's actual capacity
  or saved server allowance; do not invent current prices for an older contract. Clicking
  a card opens that space or subscription's existing details. Existing resources URLs
  remain under the same active navigation entry. Servers remains the separate inventory
  of customer infrastructure; deployment APIs and quota enforcement stay shared.
  Pair each plan card's leading icon with its title in the same header row; keep status
  at the opposite edge instead of reserving a separate icon row.
  A purchased Manage plan opens its own named detail page, with covered external servers
  in a card grid and its saved price, allowance, payment and cancellation controls beside
  them. Exclude local hosts, Cloud allocations, OAuth-connected Oblien VMs and migration sources from that grid, using
  the shared destination inventory. An empty server list stays on the plan page. Add server
  opens the normal connection form while an allowance slot is available; at the limit it
  opens a quantity-only dialog showing additional slots, the verified total for the saved billing interval and
  amount due before checkout. Change plan compares the saved plan with proposed upgrades
  or downgrades. Both use the existing locked quote/confirmation path; never calculate
  prorated charges in the browser. Reuse the management quote,
  confirmation, pending-payment and cancellation flow; browsing never starts a purchase.
  During a Manage trial, keep the expiry date and **Choose a plan** on the subscription
  card. In the final week, the billing overview can offer a dismissible reminder when
  there are no pending payments. Keep it out of checkout and server setup. Before a
  customer pays, explain that confirmed payment immediately replaces the trial.
  Keep a plain Support link with the shared help icon in Billing, Plans and each plan's
  header. It opens the normal Support page without a filled button or separate card.
- When no purchased plans are known and both inventory reads succeeded, replace bare
  `/billing` with the organization-scoped `/billing/plans` purchase route. Keep the loading
  skeleton during that handoff; plan selection lives only on the plans route. Failed or
  pending reads must never be treated as an empty account or trigger that redirect.
  Legacy Cloud subscriptions can include Basic without a separate purchase.
  Unscoped `/billing/plans` always starts a new purchase with no Cloud space switcher.
  Omit a Back to billing button from new purchases; an empty overview redirects here.
  Explicit workspace URLs retain scoped upgrades, recovery and checkout verification.
- Add Server opens directly on the SSH form. The right column starts with a four-column grid of
  labeled provider logos above **Add Cloud space**. Each VM provider opens the same
  **Add Server** layout, with **Create a VM** and **Connect existing**. Respect a
  link’s explicit choice. Changing tabs never starts provisioning.
  For Oblien, open sizing and checkout on the provider only after **Continue to Oblien**.
  Show previously authorized VMs in Connect existing. After authorization, retry a failed
  attachment with the same VM grant. An AWS, Azure or Google Cloud account opens on its Linux VM cards, or on Create a VM when its first inventory page is empty and has no continuation. Keep account switching and adding another connection in the card header. Choosing a VM prefills the ordinary SSH form. AWS, Azure and Google Cloud share the VM wizard. Use the server setup right column for its stepper, current selections, and navigation. On narrow screens, put those controls after the active form. Show regional hourly and 30-day compute prices in the size catalog and on the selected size. Use the same 720-hour month in review. New VM disks start at 50 GiB. Review includes the disk and address in its monthly estimate. Resources shows the selected machine size, CPU, and memory in one field. Open the field to compare the regional catalog in a dialog, filter by workload, or enter a custom SKU. Apply the selection before returning to review. Keep disk capacity beside its unit. Show provider catalog errors with a retry action and keep custom size entry available. Cloudflare opens
  its Workers setup. DigitalOcean, Hetzner Cloud,
  and OVHcloud reuse the SSH form with the provider’s connection guide.
  Back from a provider shortcut returns to Add Server. On narrow screens and in the connection dialog,
  render the SSH form first. The same form stays mounted while providers load or the user
  switches between buying a VM and authorizing an existing one. In the hosted purchase dialog, mark Oblien as recommended
  when available for purchase. Place the provider’s dashboard mark immediately before its name, keep its
  description to one line and show the selected provider’s regions.
  Reuse Billing's preset and Custom plans, creating a workspace only after a
  plan is chosen. Disable acquisition switching while checkout is being prepared.
- Integrations owns each cloud account’s permissions. New Azure and Google Cloud connections default to subscription Owner and project Owner respectively. The access switch changes the Cloud Shell command. Verification checks the selected grant before saving. New AWS connections show a separate, enabled **AWS administrator access** switch. It controls the AWS-managed AdministratorAccess policy on the workspace role. Existing accounts retain their recorded selection. Show the selected OpenShip services separately. Their switches control feature use, including billing imports, even when the provider role has wider permissions. Link a blocked VM request to the selected connection in a new tab so the user can verify access and resume the same request. The saved permissions disclosure shows the recorded grants. Show role instructions during setup, when editing the role permissions, or when the user follows a permission repair link. A successful recheck returns to the saved account. Check AWS placement access in the account’s default EC2 region and use that region to start server setup.
- Cloud provider pages use one header row. Account and resource details link back to
  their parent in that row. Directory cards count distinct supported services and list
  them on hover or keyboard focus. Account lists show the connection name and the
  provider email when available. New cloud connections start with an empty name.
  The selected account opens on its identity, verification status, configured permissions and linked resources. Integrations owns credentials and permission changes. Show service-specific actions beside their services in the right column. Keep an empty account inventory compact and distinguish an empty list from a connection without inventory support.
- Destination settings start with the project name and server selection, followed by runtime and resource
  controls, with a 340px navigation sidebar. Use the shared checkbox to
  save a default destination. Configuration holds rollback and backups in one
  initially collapsed disclosure in both the guided flow and the full form.
- Machine power defaults to the full available server capacity. Project settings and
  deployment setup share the resource editor and tier labels. Optional limits apply to
  containers; the managed server's purchased allocation stays separate. Catalog
  sizing is advisory. Unset build and service dimensions receive no additional Docker
  limits; Cloud admission reservations must not appear as user-configured caps.
  In destination settings, offer Full capacity and Customized as peer selection cards;
  Customized keeps the presets visible below. Keep a Back action in the page header.
- Project Settings presents curated app fields and project-wide controls in one flow.
  Keep shared environment, machine power and rollback settings there, including for
  Compose and monorepo projects. Apps & Services owns the service list and per-service
  editors; do not embed that page or add App settings / Deployment modes inside Settings.
- Source settings expose the selected environment's deployment branch through the shared
  repository branch picker and an explicit Save action. Saving uses the existing project
  branch operation, refreshes source details and environment summaries, and never redeploys.
- Ready native databases use the existing **Use in a project** connection modal.
  Preselect the opened database, keep its credentials masked, and offer writable
  consumers on the same native cluster. Explain incompatible placement inline;
  never expose a public connection option for a native database or copy its ownership.
  Other outputs from a source project keep their existing target choices when no
  native database is selected. Connection errors must remain visible and allow retry.
- Destination, runtime and resource choices share [OptionCard](../apps/dashboard/src/components/shared/OptionCard.tsx),
  including its selected border and radio marker. Do not introduce a separate switch style.
  Default new applications to Docker regardless of server memory. Preserve saved
  runtimes and explicit choices. Describe Bare as host execution inside an existing
  dedicated VM or sandbox and show the isolation warning when selected.
  Compose and image workloads require Docker.
- Base grids on the available container width so expanded navigation does not squeeze fields.
  Routing cards use two columns when their controls fit comfortably and one column otherwise.
  For AWS deployments, show the included CloudFront address, DNS providers, and manual DNS
  in one radio group. Selecting a DNS provider checks workspace connections inline. The Connect button starts provider
  authorization. Use API token opens the shared token form. Both return to the selected account’s domains.
  Cloudflare browser connections default to browsing resources when Worker OAuth is enabled.
  Keep deployment and DNS consent separate. Its token form offers DNS and Workers separately.
  Show discovered resource counts on the selected account, with an unavailable state for each denied category.
  If DNS is disabled on a saved token, offer to enable it in place. Keep a zone read refusal
  scoped to the selected domain. A manual token permission denial links to its Cloudflare
  policy settings. Check again retries the same connection and zone after a policy edit.
  Keep browser-authorized connections on the shared authorization flow. Place the connection
  and domain selectors in two equal columns with aligned labels. Stack them in narrow cards.
  When the account is fixed, let the domain selector use the entire row. Use the shared filled
  selectors and keep domain search available for longer lists. A click closes the list and keeps
  the chosen domain in the field during DNS checks.
  Check access to the selected zone before offering the root domain or a subdomain. Show access recovery
  beside the selected zone and retain it through reconnection. Review existing records for the exact
  hostname before offering replacement. Use the shared add-domain list for port routes and CloudFront
  aliases. Keep each route’s DNS connection and replacement approval with that hostname.
- Keep section spacing consistent (`gap-6` between main columns, `space-y-4` for sidebar items).
  Match action sizes within the same flow. The install action is 44px tall; shared buttons retain
  their established sizes (the default `Button` is 40px).
- A destination with one existing server uses a compact summary row; multiple servers use
  the shared picker. Keep the create-server action visible in both cases. Cloud deployments
  can reuse a server's plan or create a separate server and subscription from the same flow.
- Import discovery defaults to Cards, with the shared topology canvas as an optional view.
  Each Compose project has its own section and canvas; do not add another parent node around
  its services. Recovered Openship projects belong in the same selector; their recovery action
  and naming live in the sidebar. Selection uses the shared OptionCard surface and border.
  Discovery cards use two lines: service name with the shared status ring and selection
  control, then the image and volume count. Keep Add project beside the project name and
  show it only after selecting services, while unassigned services remain.
  Expand additional groups on demand. Selection and names survive view and step changes.
  Only draw discovered dependencies; keep scan graphs in memory without saved configuration.
- Import progress and discovery notices stay in the right sidebar. Keep scan settings in the
  shared compact menu beside scan controls. The repository summary uses the same filled card,
  inputs and dropdowns as the other steps, with concise guidance.
- Import routing uses two columns when the container has room, with a compact summary on the
  right. Expanded service controls stay in their column; collapsed neighbors keep their own
  height. Put compact Expand all / Collapse all actions above the service grid. Show detected
  domains and incomplete routes immediately, and reuse the domain, volume and environment
  editors. Routing choices are Custom, Free and Internal only, using the shared routing labels.
  Detected routes appear under Custom and retain their original import behavior until edited.
  Destination and transfer review have a final step for both same-server and cross-server
  imports. The page and modal share the whole preparation layout and controls.
- The Cloud sidebar orders its sections as Main, Settings, then Infrastructure.
  Self-hosted instances keep Infrastructure before Settings, including when connected to Cloud.
  Actions follows Jobs under Infrastructure in every platform mode.
  Cloud shows Emails directly below Apps in Main. Self-hosted instances keep Emails under Infrastructure.
  Backups belongs under Infrastructure beside Servers and Jobs.
  Missing-edge warnings use the API's routing requirement, independently of the total project count.
  Private workloads and workers keep the optional install action without an outage/attention indicator.
  Cloud and Cloud-connected installations add Support as the final entry, under Help.
  Keep it reachable for existing Cloud projects if the connection needs attention, using
  the sidebar's loaded project inventory. The private support center uses a
  searchable ticket list beside a conversation or new-ticket form, stacking on narrow
  containers with a Back to tickets action. Use the shared theme surfaces and controls.
  Tickets belong to the signed-in account, not its selected team. Keep the draft after a
  failed send and reuse the request identity on retry; switching accounts clears private state.
  Connected local installations use the person's own verified Cloud account and show its
  email. A shared team connection never exposes its owner's private inbox to teammates;
  offer a Cloud sign-in link when the current person has no personal link.
- Backups uses a compact storage summary above full-width history and destination sections.
  The project tab uses the page's Backup title once; keep Refresh right-aligned above the summary
  without a second heading or introductory description.
  Keep secondary descriptions quiet, and stack history rows on phones while retaining dates,
  sizes, payloads and restore/detail actions. Destination detail pages retain their sidebar summary.
- Keep project grid cards compact. Put status beside the shared More dropdown and
  show the domain below the project name. When a repository has no domain, show its branch.
  Use the shared `ServiceStatusIndicator` hollow ring and muted text for Live. Keep attention
  states prominent and preserve their action links. Give More menu items their shared icons.
  Put the destination in the footer below an inset divider, opposite the update label
  and age. Grid, list and filters share the same destination labels and provider logos.
  Keep the server name for a provider-backed VM and use the generic server icon when
  the provider is unknown.
  Preserve uploaded icons, catalog logos and recognized framework marks. Use the
  shared `ProjectIllustration` SVGs for the remaining projects across grid, list,
  home and deployment history. Stacked panels represent services and a single
  code window represents an app. Keep the original neutral tile and let the
  illustration inherit the theme's foreground color.
  Below the project name and domain, group Services, Deployments and Logs as text links.
  Show counts and versions inline. Keep shortcut labels visible at all card widths.
  Drafts link to their saved setup and topology. Show deployment history and logs once
  there is a deployment.
  Show Services only when the persisted count is positive; never invent a count.
  Keep Projects loading inside the same search/view layout, with skeletons matching the
  selected grid or list view and the grid’s actual column widths and card spacing. Reserve
  the same responsive 340px right column while loading, with filter and guidance placeholders.
  Use flat theme surfaces and color-only hover feedback, with no drop shadows, elevation
  or hover movement. Project names use 16px text, domains 14px, and metadata/status 12px;
  do not shrink metadata to 10–11px.
- Projects and catalog Apps have separate top-level sidebar entries and lists, backed by the
  same project data and status handling. Apps uses a compact installed list with Home's
  app illustration and a link to the full catalog alongside it. The illustration's icons
  link to available catalog apps; keep their targets stable and do not repeat them in a
  second suggestion list. Its empty state shows connected app logos and popular install shortcuts.
  Center popular shortcuts in a wider group with equal-height cards, including Explore all apps.
  Use three columns in wide page containers, two at medium widths and one on mobile.
  Keep Home's project list and the sidebar counts separate too.
- Cloud's New Project choices are Apps, Repositories, Git URL and Import existing project.
  The Connection sidebar shows registered providers as labeled logo buttons beside one another,
  with a settings shortcut for the selected provider. Lead the connection row with the account
  avatar and handle, place the sign-in method underneath, and show a checked Connected label
  when the connection is confirmed.
  On narrow screens, show the connection above the repository list and counts below it.
  Folder import and the Browse Templates shortcut are available only on self-hosted instances.
  If a self-hosted repository scan requires an explicit GitHub server identity, reuse the
  shared server picker and retry the same source with that server. Do not auto-select or
  apply a saved default while recovering from ambiguous credentials. Retain the picker
  after a failed retry so users can correct their selection.
- Credit warnings belong in Billing's overview for the selected server. Reuse its loaded
  billing state and scoped links; keep the notice inline. Monthly servers have no compute
  credit warnings. Other pages do not mount a credit tray or poll all server balances.
  Transfer uses the provider's current-period usage and explicit unlimited benefit.
  Zero available bytes alone does not mean blocked access; respect its grace/status.
  Expired compute coverage never presents an unlimited benefit as active access.
- Plan comparisons lead with CPU, memory, storage and the offer’s support level. Show
  finite project, service and build-concurrency allowances when the offer defines them.
  Omit per-service ceilings and repeated unlimited rows. Show included Mail only in the
  account views for subscriptions that retain it. Keep build time separate from
  runtime capacity. Show minutes only when the offer defines a time
  allowance. Summarize monthly coverage and shared capacity in the common checklist
  below the comparison, alongside shared capabilities. Keep additional transfer, backup
  and storage terms in a compact disclosure. Follow this with the catalog's Enterprise
  contact card; do not repeat these details inside every plan or in a separate text card.
- Each selected subscription keeps the existing overview, usage, plan changes and payment
  tabs. Plan selection offers Cloud plans and Manage your server. Manage reuses the existing
  account-scoped purchase and recovery component; load it only when selected and preserve
  Cloud form state. Disable switching while checkout is in progress. Deployment and
  acquisition dialogs use the same preset and Custom resource controls without a
  single-item product tab. The Manage URL remains available for payment returns.
- The referral program uses `/referrals` on the dashboard and website, with the account
  API under `/api/referral-program` and SDK operations in `referralProgram`. Redirect
  retired page URLs and retain authenticated SDK/API aliases for existing clients.
  Provider participant hashes, issued codes and financial payload fields remain stable.
  New checkout requests use `referralCode`; normalize the legacy field before creating
  financial records and reject conflicting aliases.
  The program is labeled **Referral** in the sidebar and page heading, with
  the shared `gift` icon in the sidebar. It uses full-width tabs for links,
  customers and payout history. Keep the
  four earnings cards above the tabs. Place program terms and first-use guidance in
  the standard 340px right column below the tabs, stacking beneath the list on narrow
  containers. Reuse the loaded overview for these terms, keeping each program's
  commission budget and reward duration paired. Enrollment and empty lists use neutral
  layered-card SVG illustrations from the Actions/Backups family, with an actionable
  heading and no invented earnings or success indication.
  Keep the minimum beside available earnings. Show Request payout only for an enabled participant
  with enough available funds, opening the shared modal on demand. Public referral pages
  reuse the Cloud catalog, pricing cards and interval control; a chosen plan continues
  through sign-in to the existing checkout with its referral intact. Verified referral
  discounts lead each eligible card with the reduced price beside a struck-through
  original. Show the discounted full annual charge and discount duration too.
  Applying or removing a code in checkout updates these same cards.
  Link creation starts with a compact discount step, then expands to plan and billing
  interval selection with per-payment earnings. Use one card per plan with monthly and
  yearly choices inside; the whole choice is a keyboard-accessible checkbox. Keep link
  name, commission terms and optional expiration in a compact side card on wide screens.
  Distinguish all eligible plans (including
  future plans) from explicit checked combinations. Annual earnings use the full annual
  payment. Separate the customer's billing cadence and charge from the referral's
  commission per confirmed payment. Explain that earnings start with the first payment,
  without waiting for the billing period to end. Renewal copy follows the program's
  reward window: a 12-month window covers the first annual payment, not next year's
  renewal. Cash payout approval remains a separate flow. The public referral page must
  choose a supported interval automatically.
  Use shared filled controls and checkboxes; keep the actions fixed while the body
  scrolls. Expiration is optional and separate from the reward period. The Payouts
  sidebar shows locally bundled, original payment-provider artwork and supported manual
  methods. Reuse those marks in visible radio cards for choosing a payout method and in
  saved-account summaries. Account editing opens a separate modal with method cards
  beside the recipient fields, stacking on narrow screens. Keep masked summaries in
  account and history views.

- Cloud plan purchases place the compact Monthly / Yearly control before Plans / Custom
  in the same purchase header. Use the existing secondary fill for the selected interval;
  do not add a decorative ring or another label row.
  Default new purchases to Monthly, while preserving a saved
  subscription or an explicit purchase intent. Show it only when the provider enables annual purchases.
  Yearly cards display the full annual price per year, with the catalog's free-month savings below;
  checkout charges that full year. Custom totals, breakdowns and extra-resource rates use the
  same selected period. Custom resets its quote
  on interval changes. Existing subscriptions keep their saved interval. Manage offers
  yearly billing when the catalog includes annual rates. Disable interval changes during
  checkout and never reuse a quote from another interval. Do not add another product
  navigation or price calculator.
  Keep referral entry in a quiet footer below the plans, using a small label,
  the shared filled input and a secondary Apply button. Do not place a native
  disclosure above the purchase header; keep applied terms and errors in that footer.
- Compute and Mail use the same plan cards. Align the illustration, description, price,
  action and limits across each row. Use the catalog to determine the popular plan,
  resource limits, available billing periods and support level. Use the shared currency
  formatter for Manage, Compute, custom quotes and Mail. Keep legacy allowances on the
  subscription that purchased them.
- The Manage page and the purchase tab each own their heading and introduction. Show the
  picker's introduction only in the Add server dialog. Place the Manage interval beside
  the product tabs below Support, in the same position as the Mail switch. On the standalone
  Manage page, keep it beside the heading. Give Basic and Priority their own cards with the
  server and health check illustrations. Keep native radio selection and the neutral
  filled action with a checkmark. Reserve the primary fill for checkout.
  Align both cards with the summary. Group the shared benefits by deployment, monitoring
  and backups. Put the server count, total and full-width checkout button in the summary, stacking
  it below the plans on narrow containers. Keep the total and checkout action in a sticky
  footer while the details scroll. On mobile, pin that one footer above the safe area and
  reserve room below the content. Short desktop windows use the stacked comparison so the
  footer remains visible. Keep checkout validation and pending-payment restrictions intact.
  Explain app deployments and image updates,
  health checks and alerts, resource
  monitoring, domains/HTTPS, scheduled backups and API access. Do not replace these benefits
  with a self-hosting pitch or promise unattended OS/app patching. Basic includes email
  support and Priority includes priority support. Basic covers three servers
  and Priority covers five. Both use the same checkout recovery and paid subscription
  verification. Keep the selection distinct from the verified paid support level.
  Only show a Basic discount when the account has verified legacy coverage. Use existing theme fills, selected checkmarks and controls, with no new product switch.
  Place the Compute link and the dedicated server quote together in a full-width card
  below the comparison. Omit it inside forms and subscription change dialogs.
  Show the infrastructure summary once an allowance is active. Omit the empty server usage
  card on the first visit. Adapt comparison columns to the available container.
- Return Cloud, Manage and Mail subscribers to the purchased service in the original
  workspace. When checkout starts inside a form, open a separate tab and leave the
  form in place. Desktop offers a fixed link back to the app. Keep credentials and
  form data out of return links. Refresh the signed-in workspace on return and wait
  for its confirmed subscription before continuing.
- Add Server reuses Billing's Manage purchase component inline when a Cloud workspace has
  no active allowance or all its slots are used. Share pricing, payment recovery and
  subscription changes; do not send users elsewhere just to start checkout. Keep the
  server form gated on the verified allowance, and reset the purchase state on account,
  organization or instance changes. Self-hosted connection forms stay unchanged.
- Keep Servers and its connection form available to members with server access. On hosted
  Add server, show the shared Manage dialog if external SSH slots are full or inactive.
  Offer a path to server options from the dialog. Every OAuth-connected Oblien VM includes
  management. Show the same dialog on an SSH plan refusal and preserve the entered values
  when the dialog closes. Reset form and purchase state when switching accounts or organizations.
- Plans & billing is the account hub: one card per purchased compute plan, one for a
  purchased Manage subscription, plus Add plan. A saved unfinished checkout also appears
  as a pending plan card; merge its warning into an existing plan's card instead of
  duplicating that plan. Show the saved offer and amount, and open its Payments & invoices
  tab. Only redirect a confirmed-empty account to new plans after inventory, management
  and pending-payment reads succeed. Errors are retryable and never mean empty.
- Each compute plan owns Overview, Usage, Payments & invoices and Activity. Overview
  shows a compact assigned-project list, plan allowances and coverage. Usage owns live
  resource measurements, billing-period compute/edge totals, the usage guide and scoped history.
  Keep the compact saved-plan summary and
  Change plan modal beside the selected tab. Payments & invoices owns that plan's portal,
  pending checkouts and renewal controls; do not repeat them as a sidebar card. Manage
  follows the same Overview / Payments & invoices structure for its external servers.
- Existing /billing/overview, /billing/usage, /billing/payment and invoice bookmarks
  redirect into the explicitly selected plan. Unscoped history links return to the plan
  hub without guessing a subscription. Preserve checkout reconciliation parameters and
  authorize organization changes before reading any plan. Legacy metered top-up receipts
  remain verifiable within their plan; monthly plans expose no top-up purchasing.
- New plan browsing has only Cloud and Manage purchase choices, with no payment/history
  tab or selected-space switcher. A preset chosen on public Pricing continues through
  sign-in without a second selection. Bind retries to the authenticated organization;
  opening or configuring plans never starts a purchase. Existing-plan changes use the
  saved terms and actual allocated disk, rather than treating today's catalog as the
  current contract. Unavailable billing models stay hidden.
- Use one scoped pending-payment read for the plan's navigation count, attention notice
  and recovery list. Keep a red payment-attention notice on the plan, including its
  payment tab, until payment or cancellation is confirmed. A pending or unknown
  cancellation cannot clear the warning or permit a competing subscription. A failed
  payment read stays retryable. Never expose another plan's payments through a scoped view.
  Resume uses the saved original checkout and price. After confirmed cancellation or
  expiry, reuse the existing plan selection and unused-resource delete confirmation.
  Show Refresh for failed cancellation checks, and provider guidance for unsupported
  cancellation; neither may mark a payable checkout as complete.
- Connected installations use the same authorized inventory and existing local aliases
  for explicitly linked Cloud servers. Clear payment state on account, organization or
  connection changes, without creating another execution link during billing navigation.
- Monthly Cloud spaces show purchased resources, paid-through coverage and measured CPU time;
  they have no compute-credit donut, exhaustion alert or credit top-up action. Keep optional
  managed proxy transfer and retained-storage charges distinct from compute coverage, with
  details in a compact disclosure. Put Monthly coverage after plan allowances in Overview;
  keep the usage guide with the measurements in Usage. Existing metered subscriptions
  retain their credit view.
  A saved monthly plan never falls back to compute credits when live coverage is unavailable.
  Hide top-up navigation and purchasing for monthly plans, including stale capability responses;
  preserve receipt verification for previously completed purchases.
  Offer only monthly and yearly plans for new Cloud spaces; do not display prepaid
  compute tiers, credit-package estimators or unavailable purchase previews.
- Cloud deployment plan dialogs show recovery guidance once above the picker;
  do not repeat the restriction message in a separate callout.
- Custom resources sit beside the preset plan choice. Keep CPU, RAM and disk controls
  with a compact monthly total, wait for a matching server quote before enabling
  checkout, and expose bundle pricing details on demand. Applying a paid resource
  change reuses the server's affected-project review and restart confirmation.
- Existing subscriptions use a compact plan-change review, with provider prices,
  amount due now, effective date and affected projects. Keep these details in the
  scrollable body and use the shared server resize summary. Upgrades activate
  after payment; downgrades wait for paid renewal. Keep pending payment and
  cancellation actions in the selected server's billing card, preserve retry
  identity after uncertain responses, and never replace the page with a loader.
- Checkout returns verify payment, paid coverage and managed-server readiness separately.
  Open the hosted URL only after checkout is ready; never reserve an empty browser tab.
  Keep a full-width primary checkout action visible if the browser refuses the popup,
  and preserve the project draft. Lock repeat submissions after a successful handoff.
  Reopening Add Cloud space recovers an unfinished subscription before creating another
  space; manual retries retain a customer-scoped creation key across modal dismissal.
  Plans & billing shows a warning count for pending Cloud plans and Manage payment.
  Reuse the organization-wide payment read in the hub and refresh warnings after mutations
  and on return from checkout. Hide zero counts and reset private state on scope changes.
  Show the subscription welcome only when setup is complete. Keep preparation and failure
  notices compact and above the billing columns, with a recheck action and a link to the existing server Activity tab
  for logs and retry. A paid setup failure must never direct the customer to pay again.
  The welcome names the purchased server, shows its saved CPU, RAM and disk, and links to
  that server and its billing. Remember dismissal per customer, server and checkout.
- Unavailable server capacity or checkout opens the shared compact checkout feedback dialog.
  Preserve the selected resources, server and retry identity. Offer an explicit email-update
  request through the signed-in Cloud support inbox; confirm it only after a saved receipt
  and link to the resulting ticket. Use the session email for replies.
  Explain that the support team follows up, without promising an automatic inventory alert.
  Connected self-hosted installations offer direct email contact; Cloud intake accepts
  browser submissions only from its trusted dashboard origins.
- Plan cards respond to their container: one column on phones, two at intermediate widths,
  and four when readable. Offer links to each plan above a stacked comparison; never rely
  on hidden horizontal overflow to reveal additional plans.
- Add Cloud space uses the shared frosted modal with the server connection action
  in its header. Wrap the billing and configuration controls on narrow screens.
- Deployment plan dialogs use compact title and action rows. Keep explanations in the
  scrollable content so the plans receive most of the available viewport height, including
  on short screens. Keep actions side by side on phones, allowing long labels to wrap.
- On `/billing/plans`, collapse the desktop sidebar automatically for comparisons with
  three or more visible plans. One or two upgrade choices,
  Custom, and loading or error states keep the normal sidebar preference. Use the picker's
  displayed choices; navigation must not fetch or filter plans again. Keep manual toggles
  across filter and purchase-view changes. The Scale canvas still opens collapsed; restore
  the normal preference on leaving and keep its override separate. Mobile navigation opens fully.

## Typography and copy

Saved Cloud server links remain visible after sign-out so local project destinations do not
disappear. Mark them **Cloud sign-in required**, with a direct action through the existing
Cloud connection flow. Distinguish a different owning account from temporary Cloud failure.
While Cloud authority is unverified, do not mount live SSH/networking/usage controls or offer
plan changes, provisioning, edits or deletion. Reconnect refreshes the same link; it must not
create another server. A missing control route on an older Cloud API shows **Control unavailable**
with upgrade guidance; structured resource and permission 404s retain their original meaning.

The **Plans & billing** account entry owns each purchased compute plan's named page.
Use the plan's offer name as the heading, rather than its underlying server name or a
“server” suffix. Keep navigation identities unchanged. Omit the extra back-to-billing
link from both Cloud and Manage detail pages; use the browser and existing sidebar navigation.
Keep usage, assigned projects, Activity and subscription management in their respective tabs.
The 340px sidebar
uses one compact plan card: icon, offer name and status share a header row; price and billing
cadence share a line; renewal and allocated capacity follow. Keep Change plan below the summary
and payment controls in the plan’s Payments & invoices tab. Hide the inline Cancel
subscription action for compute plans; cancellation belongs in that plan’s billing portal. Do not add another
Manage plan or Manage subscription detour, or repeat the selected plan in a separate picker.
Change plan opens the existing scoped quote/confirmation flow in a dialog on this page.
Size the dialog from the picker's rendered choices: narrow for one, two columns for two,
and wider for larger comparisons; Custom keeps the form's normal width. Do not refetch the
catalog or recompute eligible offers just to size the dialog. Assigned projects use compact
responsive rows, with at most four shown in Overview. When there are more, **Show all**
opens a searchable, scrolling dialog of projects from the same authorized snapshot. Reuse
one row component and existing project links; opening the dialog must not scan again or
fetch unrelated projects. Preserve keyboard focus and close it on a workspace/tab change.
Keep storage-estimation details in a disclosure.
Independent allocations retain their existing execution identities and shared deployment flow.

Cloud spaces uses the read-only provider metrics stream through Openship's authenticated monitor
endpoint. Title the card Resource usage, and show Live only after a valid sample; pause hidden pages and cancel subscriptions when
the space, account or tab changes. Retain and label the last reading on disconnect with Retry.
Recent charts contain at most 60 samples from the open page, not billed usage or historical analytics.
Provider usage frames can omit individual metrics. Resolve CPU, memory and storage independently
by measurement time from recent live readings and the host snapshot; a partial frame must not
erase measured storage. Keep each memory/storage group together, show the measurement time when a row uses an
older sample, and leave unknown values and chart gaps unknown rather than substituting capacity or zero.
Project storage inventory uses the existing snapshot request and is not scanned on every live tick.
Plan cards and deployment destinations reuse the shared inventory, project counts and catalog names.
A plan’s Usage tab combines the existing live measurements with billing-period counters and
history; each keeps its own units and source. Overview must not subscribe to live metrics or
fetch compute totals. Switching to Usage reuses the existing snapshot, and leaving it stops
the live stream. Show the allocated capacity beside the saved subscription, and reuse the
existing quote, confirmation and resize flow for pending plan changes.
Unfinished Cloud setup shows a calm Cloud space notice and does not subscribe to live metrics.

Managed resources do not expose host terminals, SSH, provider networking, Runtime API credentials,
listener inspection or manual process controls, including when opened through Desktop or an old
server link. Project logs and service consoles remain available from their project. Connected
self-hosted servers retain host administration. Failed reads show a retry and unknown usage;
never substitute zero usage or an empty project list for an unavailable observation.

Account protection lives in **Settings → Security**, using the existing settings
navigation and section cards. Keep authenticator setup, recovery codes, and
passkeys together for accounts hosted on that instance. Enrollment verifies a
code before showing protection as enabled; setup keys and recovery codes stay
inside that account's current flow and clear when the account changes.

Use the existing Gellix / SF Arabic font stack and semantic text colors. `text-sm` is 14px;
the dashboard overrides `text-xs` to **13px**, with a 20px line height.
Use `text-sm` for field labels, controls, and primary list information; use `text-xs` for hints
and supporting metadata. Match nearby page headings instead of introducing a new size scale.

Use **Domains & routing** for sections covering domains, published ports, and internal access. Use
**Domains** when the section only manages hostnames. Put shared UI copy in the locale dictionaries.
Keep hints concise and explain choices where they help the user decide.
When the Free/Custom toggle is hidden, keep domain actions such as route protection
inline with the hostname input; do not reserve a separate row for an icon.
Routing rules have visible sections for rewrites, redirects, response headers, and
URL behavior. Group proxy settings into uploads, timeouts, response buffering,
compression, headers/protocol, and upstream TLS. Use human labels and shared filled
controls; keep directive names in each group's Technical details disclosure.
SPA fallback uses one default-on switch for static sites in the shared routing editor,
available even when no rules were detected. Turning it off returns a real 404; explain
that container-hosted static sites need a redeploy to apply the change.
Trailing slashes have three choices: automatic, add, and remove. Live edge inspection
is an explicit refresh, not an automatic SSH request when the page opens. Show
proxy overrides only for targets that apply them, preserving stored values when
editing other routing rules.

Literal edge responses live behind a compact **Virtual routes** navigation row in each
domain card. Show the route count and a directional chevron; keep route descriptions and
lists inside the domain's dialog. The dialog has a fixed header with the hostname and
Add route action, plus a scrollable list. Editing a route replaces that list in the same
dialog; Back, Cancel, and successful saves return to the list. Single apps, Compose
services, and project domains use the same `DomainResponseRoutes` list and editor;
do not add a second Settings form or a page for each path. The shared editor handles path,
exact/prefix matching, HTTP status, content type, content, headers, and optional methods.
Keep its header and Save/Cancel footer fixed while the form body scrolls. On wide screens,
place response content beside the headers/methods sidebar; stack these on mobile. Use visible
filled field surfaces within the modal, label the custom content type, and switch the body
editor between content and an escaped response preview in one compact toolbar.
Default to exact GET/HEAD matching. Preview content as escaped text, never executable HTML.
Keep existing drafts on failed saves and distinguish a failed list read from an empty list.
Show **Saved and applied** only after edge acknowledgement; otherwise show saved/pending and
point to the domain's existing routing retry. Saves do not trigger an app deployment.

Virtual routes use the existing domain-scoped route-rule API and storage, but stay out of
the access-policy editor. They run after access policies, rate limits, and password checks.
The longest matching path wins, with exact before prefix at the same path; prefixes match
path boundaries. Query strings are ignored. Response content is literal UTF-8 text up to
64 KiB. Reserved platform and ACME paths are excluded. Offer the editor for domains served
by the OpenShip edge; Cloud, cluster, external-ingress, and redirect-only domains do not
support it. Older edges retain their access policies and report responses as pending until
their scripts are updated and the edge is reloaded.

Project and service route saves share the same inline preparation and HTTPS progress viewer.
The first exposed route retains proxy takeover consent and completes domain checks after edge
setup. New custom hostnames on an existing edge use the existing project routing/HTTPS check;
DNS-01 setup stays explicit. Reordering/removing routes does not request another certificate.
Refresh canonical route and certificate state after any preparation outcome.
Routing retries keep their logs inline and reconnect to the same server operation after a
refresh. Refresh domain status and the routing warning from the canonical project response;
do not clear one optimistically. A domain card has one primary repair action, including when
its diagnosis is expanded. Hostnames owned by another service display that service's verified
certificate state without offering project-owned certificate actions.

Each hostname owns its verification progress, retry messages and inline log. Up to three
domain or certificate checks can run concurrently per user across projects and workers.
Apex and redirect cards remain independent. When ownership, the project route and HTTPS
are confirmed but a proxy hides the DNS target, show **DNS target unconfirmed** and
**SSL Active** together. Keep the domain unverified and retryable until its target is
confirmed through public DNS or the connected zone.

Connection failures describe unavailable observations. Use the shared
[ConnectionNotice](../apps/dashboard/src/components/shared/ConnectionNotice.tsx) with concise warning
copy and a read-only status retry where available. Keep last-known details, label current health
unknown, and reserve repair/setup prompts for confirmed states. The root layout owns the browser/API
connection notice. Monitoring groups explicit network failures across affected servers and keeps
raw diagnostics in a closed Technical details disclosure.
Full-page resource failures use the shared `ErrorState`: compact approved artwork,
a readable explanation, and recovery actions directly on the page. Keep raw errors
and possible causes in a closed disclosure and documentation as a quiet text link;
avoid separate error and help cards. Project read failures retry in place, with the
same state visible and the retry disabled while the request is pending.
The global notice is compact and has no drop shadow. Brief transport interruptions
that recover within 1.5 seconds do not flash it; a slow individual request is not
evidence that the API is disconnected. Its retry reads API liveness only, never
repeats a failed mutation. Any newer HTTP response clears obsolete connection
failures, while the original request still reports its own error to its caller.

Service terminals distinguish a pending status read from a confirmed stopped service. Keep the
terminal mounted when a status check becomes unavailable; offer a manual terminal connection
while status is unverified, using the same authenticated PTY transport. Use the shared terminal
shell and connection notice for checking, unavailable and stopped states, with a status retry
and a relevant next action. Connection attempts can be cancelled. After a session has connected,
show reconnect feedback above its retained output instead of covering or replacing it.
When a shell opens, refresh the canonical service status; do not mark it running optimistically.

Catalog category filters match the Library's tabs: compact `text-sm` labels with `px-4 py-2`,
`rounded-lg`, and a filled `bg-foreground text-background` selected state. Inactive choices use
muted text and a subtle hover fill, with no decorative border around each option. Preserve
keyboard focus and expose the selected filter with `aria-pressed`.

Use the shared icon library and the [icon guide](client-icons.md). Avoid decorative icons that
repeat an adjacent label or add clutter to a compact row.
Project rows and deployment history share `ProjectStackIcon` after the catalog-logo and
favicon choices. A missing or unrecognized framework uses the neutral application icon;
only a declared static framework uses HTML5. Service-group deployments with no app framework
use `layers`, based on their saved execution mode. Adding services to a recognized app must
not replace its framework artwork.

Migration retries reuse the shared destination picker after a fresh scan, even when opened
from an existing run. Keep loading, fetch errors and empty inventory distinct, and preserve
the selected destination's validation and transfer review before enabling Migrate.

Use equal-width source cards in **Import an existing project**. Let the container fit one,
two or three columns. Cloudflare, AWS, Railway and Vercel share a saved connection picker.
Place **Add connection** in the menu, or in a compact empty state when no accounts exist.
Open the provider in **Settings → Connections** for credentials and return to the original
import source after saving. Check the returned connection ID against the active workspace
and provider before loading projects.

For account discovery, show suggested applications first and keep the full inventory one
tab away. Only deployments can be primary. Label infrastructure as supporting resources.
If exactly one app uses a resource, let its row lead to that app for review. Explain detected
and inferred links. Adding a reference alone never draws a traffic edge. Show selected resources in the topology preview.
Group partial checks by scope with a retry action and use the shared disclosure control.

For Cloudflare and AWS, filter deployments by account, type and applicable region.
Open an existing link in the regular project shell. Reuse Overview, Apps & Services,
Topology, Domains & Routes, Deployments and Settings, including mobile navigation.
Show only supported tabs and controls. Older infrastructure-only imports offer a fresh
application import from Overview and safe removal from Settings. Explain that refresh
reads provider metadata and unlink removes the local project only. Offer **Manage deployment** for supported resources. Load live
actions for one target, show the current setting and impact, and require explicit confirmation.
Keep provider changes separate from creating a new Compose draft.

For shared ECS clusters, start with an empty selection. Keep service search, bulk selection and
resource assignments together. Let users adjust detected matches and inspect the selection with
the shared topology viewer. Use the same service details in review and on a linked project.
Offer **Convert to Compose** separately. Show the proposed task sizes, price estimate and settings
to review before opening the private draft in the normal configuration wizard. Never imply that
creating the draft moves traffic or copies a database.

Railway and Vercel imports share the Connect, Select services and Review & import steps. Show
one destination project when the source services share a compatible Git checkout. Environments
with multiple repositories, branches or revisions create a project per service, connected privately
on the same destination server. Show each destination name in review and the project count in its
summary. Name the import once in the destination sidebar; service cards edit service names.
Progress links once per destination project.
Review and saved progress share a Domains & DNS guide, using the provider's recorded domain
ownership per service. Imported custom domains are saved through the normal migration routing
path, initially unverified. Distinguish domains that need DNS changes from provider URLs that
need new addresses. Link once per imported project to the existing Domains & Routes flow for
destination records and verification; do not duplicate DNS editors or imply cutover is automatic.
Show provider marks through `AppLogo` and service marks through `ServiceIcon`. Reuse the Connections
form for authorization and tokens, with an explicit access test and retry. The provider import
heading and Change source action belong in one compact `bg-card p-5` sidebar
throughout setup and review. Use the standard 340px right column across these steps, with
the provider mark beside the title. Keep setup brief: the token action stays visible, while
connection access, data-transfer guidance and secondary links sit under Import details.
Keep the current step's primary action in this sidebar too. Test access, choose services,
check the import, then start it. The connection form in Settings owns submission and validation.
API token inputs show the
entered text with autocomplete, capitalization and correction disabled; they retain secret
storage and never prefill saved token values. Keep service cards
compact; expand configuration for missing secrets and review blockers. Within configuration,
show environment fields directly under a heading; do not nest another disclosure or change
their visibility when a missing value is supplied. The final review lists
what will be copied, kept external or started empty, and collects any required source-pause
acknowledgments. Changing the source, destination or selections invalidates that review.
Use the shared destination picker and durable migration progress; never add a preview-only
import path or claim that metadata access verifies a data transfer.
The shared destination picker stays a dropdown even with one available server or plan.
Keep Add server in its menu so selection and acquisition use the same control across
deployment, migration and setup forms. Explicit read-only bindings remain summaries.
Stopping an import is a durable request. Keep Stopping visible across refreshes until the
worker finishes transfer cancellation and recovery. Retain saved projects and copied data;
never show completion merely because the cancellation request was accepted.

Catalog brand artwork is bundled in both dashboard and website public assets and mapped in
the shared `AppLogo` renderer. Preserve upstream attribution and keep setup behavior in
catalog definitions, rather than adding app-specific dashboard branches.

## Catalog forms

Use [AppSettingsForm](../apps/dashboard/src/components/app-settings/AppSettingsForm.tsx) for
install and installed-app settings. Templates define fields and optional layout hints; the
dashboard owns styling. Keep grouping and column choices in catalog JSON instead of checking
app ids in React. A future preview should use this same renderer.

The [catalog reference](../apps/web/content/docs/reference/app-catalog.mdx#form-layout) documents
`installLayout`, group `columns`, and field `fullWidth`. Preserve value state, visibility rules,
validation, and draft behavior when changing presentation.

App routing defaults follow endpoint intent, independently of the deployment target. Public web
UIs and APIs start with domain routing; raw database ports start internal unless the catalog
explicitly says otherwise. Honor `defaultMode` and `allowedModes`, and preserve saved choices.
Cloud availability selects free versus custom domains; it does not decide whether a UI is routed.

Public deploy links open the configuration form first. Its destination settings are editable
before Deploy. On a first source deployment, Deploy opens the shared server picker when
multiple destinations are available, a hosted user is deploying to a connected SSH server,
or an own-server link still needs an explicit choice. Prefer a connected server over an
unpaid Cloud space when selecting a default.
The dialog shows the project and branch and requires a ready selection to deploy. Catalog
forms keep the same picker inline. Offer Add Server when no servers are connected.
Keep loading and failed reads distinct from an empty list. Saved project destinations stay fixed.
Hosted SSH setup opens without a billing read. Testing or saving an SSH connection checks
the current allowance on the API. Keep entered credentials when closing the Manage dialog
and clear them when the workspace or account changes.

## Checking a change

Inspect light, dim, and dark themes; narrow and wide containers; and expanded and collapsed
navigation. Check keyboard focus, open dropdowns, long labels, and RTL when the layout changes.
Use focused behavior tests for changes to field selection, validation, or payloads. A copy or
spacing adjustment needs visual verification, not a test that asserts a CSS class string.

## Mail webmail recovery

Manage Fail2ban bans from the mail server's existing Health row in the shared drawer.
Load jail details only while open, retain the last reading on refresh failure and
disable mutations until current status is available. Ban actions select an explicit
jail; review the exact IP and jail before applying either action. Use server-reported
management capability and the existing mail API; Cloud mail does not mount this panel.

Cloud Emails opens a single mail plan directly. Workspaces with multiple mail plans first see a card for each plan. Each card opens its own mail service or setup, and a back link returns to the cards. Hosted mailbox subscriptions open on the Overview tab of the shared mail admin panel.
Before a worker is assigned, Overview shows plan limits, sending usage, mailbox hosting status and sender domains.
Connect the first sender from Overview. Submitting the domain opens its DNS ownership records. On Sending, the domain picker doubles as the heading and includes active mailbox domains that still need sending setup. Keep the selection in the URL and clear it when switching plans. Verification, the sending limit, tests, SMTP settings, API keys and examples follow that selection. Usage and plan-wide SMTP relay credentials stay available across domains.
Show the selected domain, monthly allowance and sending activity in the right column. On narrow screens put the domain first and usage after the setup tools. Keep **Sending activity** collapsed with a 24-hour summary. Show holds and errors even when collapsed.
The Domains list shows ownership and monthly usage before mailbox hosting is active. On hosted plans, group each mailbox domain with its status and sending action. Keep **Review DNS records** in the row menu. Sending refreshes the selected sender while visible. Show only names, types and statuses for unresolved records there. Keep values and configuration in the DNS review. **Verify** runs a new check on request.
Place **API keys** and **Send from your app** in the main column. Show the key prefix, creation date and last use, with revocation in the row menu. Show the masked, copyable OpenShip key once. After dismissal, display only the stored prefix. Mark previously issued Oblien keys so their owners can revoke them after migration. Offer independent copy actions for the endpoint, SDK example, agent skill and cURL request. Examples use a server-side environment variable for credentials.
The test uses the selected plan’s sending allowance and shows the provider receipt with a delivery status refresh.
Before a mailbox host is assigned, the Mailboxes tab shows a webmail preview that opens at full size.
Customers with mailbox coverage can activate an available shared or reserved host here.
After activation, keep the preview until the first mailbox domain is added. **Add domain** opens the
same setup within the Domains tab from Overview, Mailboxes and Sending. The tab header, dashboard buttons, domain guide and DNS records panel use the same components as the rest of Mail. Place the DNS guide beside the domain fields on desktop and stack it below on phones. Collect the domain first. Default to sending and receiving when both are available. Keep the receive-only option, description and quota under **Advanced**. **Review DNS records** uses the selected sender’s tenant-specific ownership proof for both receiving and sending. Receive-only setup has its own service proof. Request the sender identity when the customer reviews sending setup. The provider can issue signing and bounce records after sender ownership is verified. Present the receiving MX as a separate cutover after mailbox creation. Back preserves the draft. When adding inboxes to an existing sender, open verification directly.
Show the selected mailbox plan’s storage limit beside its quota fields. A domain default applies to new mailboxes, which share the tenant’s storage allowance.
After ownership verification, open the saved domain’s DNS tab. Reuse the self-hosted Mail **Records for publishing** panel for setup and saved domains. Each card shows the DNS type, any priority or verification feedback, and copyable Name and Value fields. A successful copy highlights the field while the records are open. **Copy all** in the panel header includes MX priorities. Show signing and bounce records as the provider issues them. For new sender registrations OpenShip requests `openship-bounce.<sending-domain>` as the return path. Publish the provider’s MX and SPF records at this subdomain. The receiving MX stays on the mailbox domain. Reopening a previously registered sender reuses its existing identity and credentials. One verification action refreshes the domain’s checks. Show pending DNS as a muted line with a clock and the last check time. Use a compact inline alert when the verification request fails.
For receive-only domains, offer sending setup beside the saved hostname. Sending-only plans retain the sender form.
On an empty Domains tab, place a short DNS guide beside the setup action, stacking it below on narrow screens. Describe the records relevant to that mail service and show their actual values during setup.
Mail and deployment screens share the DNS provider connection, change preview and apply controls. Keep the domain, ownership status and verification action in one responsive header. Use compact provider controls during hosted setup, with manual setup selected by default. Review sending and receiving records together for the selected domain. Sending-only domains include signing and return-path records only. During inbox setup, show the incoming MX with a reminder to create a mailbox first. Include it in the provider preview once the mailbox exists. Apply only the reviewed changes. When all checks pass, replace the provider controls with a compact, copyable record table. Recheck MX and any dedicated mail hostname alongside the sender checks.
Keep the selected provider and account together. Show changes and conflicts side by side when space allows, with conflicts first on small screens. Keep the current and required values visible through a partial update. Show MX priorities and flag changes to incoming mail. Link to Cloudflare DNS for manual review and keep **Check again** separate from applying changes. Collapse records already in place under a disclosure with a count. A successful provider write still requires the domain’s own DNS verification.
If capacity is unavailable, show the hosting status with **Check availability** and a link to Sending.
Keep the same availability and activation actions compact in Overview. Sending-only subscribers
land on Sending. Their Mailboxes tab shows a webmail preview and a link to mailbox pricing.
Paid Email API customers can review a change to a shared mailbox plan on their existing subscription.
Customers with mailbox coverage enter setup, and existing mail services open their dashboard. For first-time users, show the webmail
preview with a link to the Email plans tab in regular Billing and a Connect your mail server
action. Existing OpenShip installations open their own authenticated Emails dashboard. Existing
IMAP providers connect through the webmail app. Pricing and checkout belong in Billing, and
the public Pricing page includes mail alongside compute and management. Billing lists active
and pending email plans in its normal plan inventory. Mailboxes include the Email API.
The hosted dashboard has Overview, Mailboxes, Domains and Sending tabs. Each
domain links to its DNS records and mailbox list. The overview shows plan usage and
the number of messages in the IMAP Inbox across the service, per domain and per mailbox.
Use one Mailbox activity header above the two-column mailbox grid. Show the Inbox total for the current
selection beside the heading. For multiple domains, put the domain switch in its own compact card above the protocol settings in the right column.
On narrow hosted dashboards it sits directly above the mailbox activity. Its options include domain counts and it scopes
the grid from the same Inbox snapshot. Each live address opens its domain’s mailbox list. Hosted mailbox cards
show accepted and pending recipients against the sender’s monthly cap or the selected plan allowance.
The Sending tab uses the same control for each sender domain. Billing admins can set a cap, block sending
with a zero cap, or clear the cap to inherit the allowance. Other readers see usage. Hosted dashboards link to the
published webmail address in the header. Once the workspace has an active mailbox, its IMAP and SMTP hostname
and ports appear in the **Protocol settings** card beside mailbox activity. The card opens expanded. Show the copyable hostname once, with a Manage sending link on the right that opens the SMTP section. Pair incoming and outgoing settings in two columns.
Sending has a collapsed **SMTP** section. Expand it to select a mailbox, copy its connection settings and manage device passwords when available.
Load additional mailbox cards on demand.
Hosted and self-hosted Mail use the same New mailbox dialog. Give the address and password a full row each. Place name and quota side by side when space permits and stack them on phones.
In the Mailboxes table, use a labeled Manage menu for password changes, mailbox settings and deletion.
The password dialog identifies the mailbox beside its avatar. Place Generate beside the label, with reveal and copy controls inside the full-width field. Delete opens a confirmation with the mailbox address.
Show an unavailable count as a dash.
Mail and project overviews share the same status card label and value typography. Mail quota rings round
percentages down to whole numbers and show positive usage below one percent as `<1%`. The sending ring shows accepted
recipients divided by the selected plan’s period allowance. Remaining capacity accounts for pending
reservations. The overview puts accepted, pending and remaining counts behind the help icon
beside Monthly sending. The Sending tab shows those details inline.
Keep **Extra recipients** and the plan upgrade action compact beside the sending allowance.
Each opens the mail pricing dialog. Show one-time pack prices and expiry before checkout.
Use a single row of pricing cards on wide screens and wrap the cards as space narrows.

In self-hosted Mail Server Setup, default to **OpenShip managed sending**. **Continue** opens the
Sending API tier cards in the mail pricing dialog. Keep the form open during checkout and offer
existing sending plans before asking for payment. Select the new plan once the linked workspace
confirms the matching Sending API subscription. Below the pricing cards, explain who manages
sending IP reputation and when the installer creates a domain-specific key. Keep domain setup
and installation user-initiated. Show the reverse DNS prompt only for direct delivery.
Use filled inputs without borders and a compact server summary with the next action on the right.
Stack the summary below the form on narrow screens. Show provider credentials only for **Custom SMTP**.
Keep **Direct delivery** available without linking a Cloud account.

Use the shared pricing card skeleton while the Mail catalog loads in Billing and mail setup.
Keep existing offers visible during a refresh. Use a compact switch for Shared mailboxes, Sending API and Dedicated mail server in Billing.
Place it at the end of the product tabs below Support. On narrow screens, move the switch
below the tabs and let the labels wrap. Keep the same order as public pricing. Use the selected product’s sending allowance and rate. Show mailbox and
storage limits for inbox products. Dedicated mailbox capacity depends on the VM.
Keep the pricing catalog focused on product selection and tier cards. Show the current tier on its card and keep dashboard and billing management actions in the plan detail view.
Dedicated checkout reviews one monthly total, itemizing the new VM, usable mailbox storage and
sending allowance. Each dedicated purchase opens an independent service in the same Emails panel.
Dedicated Webmail gets a managed App address. Once the project exists, **Manage webmail address**
opens its standard Domains tab, where customers can connect a custom hostname and verify DNS.
Opening a dedicated plan stays in Emails. Its Overview, Mailboxes, Domains and Sending tabs use the same components as shared mail, including during provisioning. **Manage mail app** opens the linked project for deployment and webmail configuration.
During installation the App overview shows separate statuses for the Webmail deployment and the mail
engine. Link to the App’s deployments and offer mailbox sign-in once the complete service is ready.
For an existing paid subscription, **Change plan** in Emails and Billing opens the plan cards
for that subscription. Use the shared billing review to show changed allowances, the prorated
amount due and the next invoice before confirmation. A larger dedicated disk stays on the
existing VM and its restart appears in the review. Pending changes can be reopened from the
same subscription to complete payment or cancel a scheduled change.

When a mail registration has lost its webmail link, the Deploy webmail screen
shows existing catalog apps that already use that mail hostname on the mail
server. Suggestions are read-only and require an explicit selection before
Reconnect and deploy. Reuse the selected project's credentials, service and
volume identities. Keep its server and hostname fixed during recovery, and show
that constraint inline. Never create a second app or grant hostname ownership
just because an app looks like webmail. A failed status read shows the shared
error and Retry state; a changed link requires refreshing before another attempt.

## Cloud authorization

Desktop, self-hosted and CLI Cloud consent share a compact identity panel. Show
the signed-in account (name, email and avatar) and the actual active organization.
Use explicit Switch controls; expand organization choices inline without leaving
the request. Never substitute the first organization when the session has none.
Loading or failed organization reads show a skeleton or retry beside the identity
and block authorization. Account switching signs out before continuing to login;
organization switching reloads the same request after the server confirms the
session change. Preserve callback, device mode, state and PKCE parameters, and
require another explicit Authorize click after either switch.

In the deployment wizard, Include www keeps the two hostnames as normal public
endpoints. On Cloud and self-hosted destinations, adding the sibling keeps the typed
hostname primary and redirects the other with HTTP 301. A filled
Domain behavior selector offers either hostname as primary or Serve both. Derive
that selection from the endpoint redirect fields; do not persist a parallel mode.
Keep existing choices until explicitly edited. Show the redirect target in the
collapsed domain row and hide app port/static-path fields for redirect domains.
Choose a serving hostname for primary metadata. Offer the same choices for Cloud
projects opened in Desktop and for projects managed directly in Cloud. Provider
implementation details belong in engineering documentation.

Deploy-domain autosaves preserve edit order, including switching to None. Queued
writes are discarded when the account or organization changes. Reuse the shared
keyed mutex and API scope generation. Project route edits share the existing
project runtime lock across preparation, persistence and live application, keeping
a primary-direction change together across concurrent requests.

## Personal appearance

Dim uses near-black surfaces with a small lift between the page, cards and menus.
Use white at graduated opacity for its text, with clear body copy and labels;
keep secondary text readable without adding a colored or gray tint. Preserve its
established status colors. New Project uses a solid soft lime fill with dark text
in Dim. Keep it flat, without gradients, highlights or a colored glow.
These refinements are specific
to Dim; preserve the Light and Dark palettes. Sidebar section labels keep the
original small uppercase treatment, wide letter spacing and muted foreground.
Define these values in the shared tokens rather than component overrides. Maintain
the translucent card fill and its matching `--th-card-on-page` composite so nested
cards and scroll fades remain consistent.

Keep the original Appearance card and its four immediate theme switches in Settings → General. Its Customize button opens the editor inline at `/settings?tab=general&view=appearance`, keeping General selected in desktop and mobile navigation. Provide Back to General; do not add a dedicated Appearance tab. Inside Customize, use compact labeled icon buttons for Light, Dim, Dark and System instead of large preview cards; keep New theme alongside the selector and preserve the original cards in General. The editor owns personal themes, token editing, typography and portable JSON import/export. The registry and built-in values in `packages/core/src/appearance.ts` and `appearance-defaults.json` are authoritative. Regenerate `apps/dashboard/src/styles/theme-tokens.css` with `node scripts/generate-theme-tokens.mjs`; `theme.css` retains utilities and semantic aliases. Do not duplicate palettes in components. Preset thumbnails use the immutable built-in values; previews and their bridge aliases resolve within `[data-appearance-preview]`.

Use one versioned format across dashboard, API, SDK, CLI and native operations. Save is user-scoped and explicit; a draft updates CSS variables live, while failures preserve the draft. Read failures must not become editable server defaults. Cache by API origin and authenticated user, discard late responses across account switches, and paint validated cached variables before hydration. Mirror only the saved built-in/System preference and resolved base palette to the `openship-theme` cookie so SSR renders the right theme and page background immediately; keep custom tokens and fonts in the scoped cache, and never persist a preview to this cookie. The editor's recovery controls use the immutable base palette and system font so users can always reset an unreadable theme. WOFF2 assets travel in JSON; do not load arbitrary remote CSS or fonts from imported themes. Terminals subscribe to the shared appearance event, update their existing renderer and refit without reconnecting the PTY.

## Managed public ingress

Cloudflare Tunnel setup belongs in a self-hosted server's existing **Security** tab.
Reuse the shared credential editor inline; send saved credential IDs to ingress operations.
Use compact status, a skeleton during reads, and `ConnectionNotice` for unavailable
status so a failed request cannot look like an empty setup. Poll only pending work
quickly, and stop polling idle connection cards.

Domain cards keep their existing external-ingress row with an inline **Manage** action.
Show the persisted tunnel/DNS/Access phase and retry errors there. Server defaults apply
only to new custom domains and must be explicit in the deployment and Add domain forms.
Existing hostnames keep their Access choice when server defaults change. Close or reset
private dialogs on account/organization switches, discard late results, and guard
backdrop, Escape and close buttons while a write is in flight.

The project Apps & Services view keeps runtime-role configuration and live role replicas
available when the primary app is represented by a service row. The existing role editor
reads support from the API; do not add a duplicate primary application card. Service-only
changes retain the web process and roles, while the toolbar wraps on narrow screens.

Apps & Services uses one list from the first app onward. Primary applications use
`WorkloadListItem` and `WorkloadDetailHeader`, the same row, header, switcher and tab
layout as services. Keep the common tabs in the order Overview, Environment, Logs;
show additional runtime capabilities before Settings. Adding infrastructure adds
rows without relocating the application. `/services/application` is its stable
address, including after its backing service row is created or the last companion
is removed. The API's `applicationMode` resolves configuration ownership: project
controls for an inherited primary app, service controls when existing overrides or
a different deployment pipeline require them. Never discard service overrides to
make the screen look uniform, and never send a synthetic app ID to service APIs.

Reuse `EnvironmentPanel` and `EnvironmentVariables` in app details, services and
shared project Settings. Keep primary app runtime configuration in its Settings
tab; project Settings links there and owns shared inputs and project-wide limits.
For a single app, the Settings environment shortcut opens its Environment tab.
With companions, explicitly label project-wide inputs “Shared project environment”.
Keep Save separate from Apply & restart and Rebuild & redeploy. Project apply stays
available after reopening, uses the existing deployment engine, and links to its
actual progress without claiming the running values are synchronized. Static and
single-app Cloud destinations offer rebuilding. Service environments retain their
live comparison, source review and focused apply operation. Protect integration
values, preserve untouched secrets and drafts across local tabs, and retain import,
text editing and download in the shared editor.

Webhook delivery rows show a short, localized explanation below the repository when change analysis records a decision. Reuse the existing feed; keep unknown reason codes out of user-facing text.

## Resource topology

Use the shared topology canvas for projects, import and AWS review. Let service
names wrap and measure the rendered cards before choosing a horizontal or vertical
layout. Reserve space for route and binding labels. Keep repeated relationship
details available on selection. Use a grid for unconnected resources.

Open large diagrams at a readable zoom near the public entry point. Fit shows the
entire graph. Arrange clears manual positions and recalculates the layout. Store
manual positions only for saved projects. Workflow steps and expanded replicas
keep their explicit coordinates.

## Topology scaling

The inspector's tab bar is the single Scale entry; do not repeat it as an Overview
button. Show status once beside the resource name. Put lifecycle and deployment
actions first in Overview; keep IDs, ports and addresses in a collapsed Runtime
details section at the bottom. Use quiet filled action buttons, not a bordered
card for a single status word.
Keep instance counts in the cluster scaling panel. Show observed readiness and
let users refresh status from the section header. A single VPS can use an existing
Swarm manager. Link to Servers to connect it. Selecting a manager only updates
the draft until the user reviews placement. Explain that a single host shares
capacity and availability across all its instances. Show the environment-wide
count for stateless services and flag services pinned to local data.
Duplicate creates a separate project with independent data. CPU, memory, swap and moving the environment belong in a collapsed
Advanced section. Use short scope hints and the shared swap switch; retain resource
validation, pending-change review and destination capability checks.
Duplicate opens an 880px dialog with service selection on the left, destination
and copy name on the right, one action after both. Stack these on narrow screens.
Allow the source server for copies and clear it when switching to Move. Do not
enable submission until services have loaded; retain empty selections and provide
retry on load failure. Offer one action to include all required services, including transitive dependencies. Explain the data-copy pause, independent storage, missing
dependencies and absence of domains before confirmation. For a different server, reuse
the migration wizard’s transfer selector so operators can choose a control-host relay.
Progress and recovery stay in the shared migration session.
Application replica changes show the observed and requested counts in a review
before calling the existing configuration release API. Preserve stale-release
preconditions and action locks. Unsupported Kubernetes Compose workloads, storage,
and Cloud destinations show their capability reason; do not advertise application
copies as synchronized replicas. An existing compute cluster can open the shared
runtime setup inline, preserving the workload draft. Embedded setup omits runtime
removal and unrelated navigation; continuation rechecks readiness and does not
deploy an application.

Managed database nodes have Overview, Scale, and Details views.
Replicated database data members are expanded in the project overview by default,
with primary/replica roles, readiness, servers, and replication arrows. Keep a
compact toggle for large graphs. A transparent logical database header retains
settings and writer/reader bindings; individual pods remain inspection-only.
Never invent members from the requested count or a primary from pod ordinals.
Sentinel voters are counted separately and remain inspectable in Instances.
Single-instance databases stay as one card. Scale shows the primary/replica or shard
layout, observed readiness and timestamp, and reviews changes against the saved
sequence. PostgreSQL presents a read-replica count;
Redis replication and sharding remain distinct. Connection fields allow explicit
writer and reader bindings, explain application-side selection, and keep secrets
masked. Use semantic surfaces and existing controls, with progress from saved
operations. Account, workspace and instance changes reset private drafts/reviews.

Fine-grained token capability hints describe the enforced operation scope. Deployment trigger access does not promise cancellation, rollback, or deletion; those keep their project admin requirement.

Monorepo imports start with an explicit **Choose apps** step. Detection supplies candidates;
CLI tools, mobile apps and packages are never enabled just because they have a port.
Show selected app cards only, with **Change selection** followed by **Add more** on the
right of the section header. **Add more** opens the repository folder picker. Folder
selection reuses repository browsing and detection, while
commands, environment and framework edits reuse the existing app form. Rescans retain
user choices and manually added folders. Keep each route on its owning app. The sidebar
shows at most three domain rows, a total count and **View all**; the shared domain editor
uses an app selector and a public-access toggle. Changing wizard settings takes effect
when saved or deployed, according to the existing wizard action.

Service detail headers keep Open, Redeploy and image-update actions in the shared More
menu. Reuse the existing runtime-update actions and operation guards; Settings remains the
place for the full lifecycle controls. Volume cards must allow their action menu to extend
outside the card instead of clipping it with `overflow-hidden`.

Service environment saves review inherited project values and direct Compose references
before offering a shared update. List the affected services by name, allow per-variable
selection and keep **Only this service** explicit. Derive the review from the existing
environment resolver; equal names or literals do not establish a shared source. Keep
secret values out of the review. Save shared and local edits together, reject stale
reviews, and link to each affected service's existing environment apply/redeploy flow.
Explain that these settings live in Openship and do not edit repository files.

Show **Build & runtime**, **Build only**, and **Runtime only** as persistent tabs in editors that
support phase selection. Selecting a tab opens its rows or text draft. New environments start
on **Build & runtime**.

Environment toolbars keep **Add variable** beside Paste/Upload .env, and insert its row at the
top so long lists do not require scrolling to add a value. **Edit as text** switches the body of the
same card to a .env textarea for the active scope. **Edit as rows** switches it back. After an edit,
**Apply changes** validates the
complete draft before updating the host's existing rows; Cancel discards it. Normal Save and
deployment actions remain responsible for persistence and runtime changes. Preserve saved-value
masks, secret classification, source identities and managed-row restrictions. Never fetch saved
secret plaintext merely to open text editing. Quotes and multiline values use the shared .env
parser and serializer; reject invalid syntax and duplicate keys instead of dropping lines.

### Adding project services

- The topology resource chooser has a compact header with Close and a padded, scrollable body. Fit the chooser to its options within the canvas height; keep resource forms in the full-height inspector.
- Services and Topology share the same Add service modal. Its compact source selector offers Catalog, From repository, Custom image, and Connect existing; a searchable category dropdown replaces a permanent catalog sidebar.
- Repository builds use the current project's repository and branch. Browse folders and files through the shared repository path browser; manual paths remain available if browsing fails. Show build context and Dockerfile paths relative to the repository root, with inline validation and a save-then-deploy hint.
- Reuse the existing service create fields and deployment action. Do not label every self-hosted destination “Local Docker” or add a second build pipeline for this form.

Project and Compose service routes reuse `PublicEndpointsCard` and `WwwDomainControls`
in deployment, Add domain and saved-route editing. Offer www for each root domain,
including multi-part suffixes, and omit it for subdomains and wildcards. Edit a
service hostname and its www pair together; preserve other services, ports and domains.
Keep changes as a draft until Save, then use the existing routing update and HTTPS
verification flow without rebuilding the application. A new www hostname keeps its
own DNS and SSL status; pending DNS must not make the existing domain look broken.

## Assistant workspace and consent

Failed deployment headers and failed app setup pages offer
**Investigate with AI**, using the shared assistant icon and secondary button.
Open app issues use the shorter **Fix with AI** action and prepare a repair request
that investigates, applies an appropriate authorized fix and verifies the result.
Comfortable issue rows give the name, status and actions separate columns on wide
containers; actions move below details on narrower lists so buttons never squeeze
the status. Compact issue rows keep an accessible icon action. Monitoring's page
header offers **AI health report**, preparing a read-only report of the current
workspace's apps, deployments, services and accessible servers. Activating these
actions in the current tab opens the assistant and sends the prepared request once
the existing connection and model checks are ready, using the normal send path.
Editing the draft or selecting another conversation cancels the queued send.
Copied links, new tabs and refreshes open an editable draft; the URL alone never
starts work. Failed sends use the normal manual retry, without an automatic loop.
Investigate remains read-only; Fix with AI retains its explicit repair intent.
These actions never enable the assistant or grant access by themselves. Carry only resource IDs and
the originating resource scope in the link, never logs or error text. Preserve the
request through assistant setup, reject a mismatched account/workspace/Cloud connection,
and keep existing repair actions alongside it. Resolved issues and update notices do
not offer an investigation shortcut.

**AI Agents** is the platform navigation label. Inside the enabled workspace, keep a
collapsible 340px navigation column on the right, matching the normal dashboard summary
column. The main conversation occupies the remaining width beside the platform navigation.
Pin the general OpenShip assistant first; list specialists with their character avatars,
latest task titles and working indicators. Keep Automations in an expandable group with
actual paused/enabled/running state. Selecting an agent resumes its last visited valid
conversation, falling back to its latest task. An agent with no chats opens an empty native
conversation; selecting it never starts work. Store only conversation IDs, scoped to the
account, workspace, connection, host and agent, and validate them against the current list.
Keep the switcher focused on agents and automations. Do not add Recent chats or a history
footer to it. The header history icon opens searchable conversations in the existing compact
420px right drawer, with New chat and rows grouped by date.
Selecting an automation shows its fixed steps, run history and links to its existing
investigation chats. Edit settings or select a step to edit inline with the shared form.
On small screens, open the same navigation in the shared animated right drawer. Closing it
restores focus. Keep configuration in the existing agent drawer, closing mobile navigation
before opening a configuration drawer. Preserve the chat draft while configuring an agent
or inspecting an automation. The header contains identity, navigation toggle, New chat and
the settings menu and conversation history icon; agent and automation switching belong in
the navigation column.
Opening AI Agents restores the last visited conversation for the current account, workspace,
Cloud connection and host after checking the scoped list. Explicit chats, automation selections,
New chat and investigation drafts take precedence; background polling never replaces a draft.
Place the opening prompt directly above the composer, with compact suggestions below it. In
the opening prompt, use a medium-weight 30px mobile / 36–40px desktop heading
and semantic text colors. When a host connection is discovered but needs explicit
reuse, identify it on the provider card instead of asking the user to sign in again. In
an existing conversation, scroll messages independently and keep the composer at
the bottom. Show user messages and response content directly, without a repeated
conversation title or provider name/avatar above each response. The page header
identifies the active speaker with its name and a General/Agent/Automation label.
Keep character avatars in the switcher; chat titles appear in history. Omit the
permission/keyboard helper line below the composer.
Pending agent questions use a compact **Waiting for your answer** disclosure directly above
the composer. **Answer** expands the controls in place; keep the regular composer available.
Use a rounded translucent card, bound the answer area with its own scroll, and keep
**Send answer** visible below it. While expanded, softly blur the transcript behind the panel
with a 6px backdrop and a light theme-aware tint. Keep the question controls and composer sharp;
the visual backdrop must not intercept clicks or scrolling. Fade it with reduced-motion support,
and remove it when the panel closes or its questions are resolved.
Collapse preserves unsent choices and text. Multiple requests
share this panel, with separate drafts and retry identities; both live and message-mode
questions use the existing response path. Show submission failures inside the panel and
remove resolved questions when the conversation refreshes.
Before the assistant is enabled, use the normal `PageContainer` width and padding,
a 24px page heading with subtitle, and 24px spacing below the header. Do not add
another width cap or independent scrolling region inside the page. Match Projects
and Servers with a 340px action sidebar, a 24px column gap and the 60rem container
breakpoint. The left column has a standard centered empty-state card: 80px `ai-mcp`
artwork, a 20px heading and a short description. Keep the **Deploy**, **Investigate**
and **Automate** examples in a soft section below it. The right column has one
**Build with your agent** card using standard `p-5` padding and a 16px heading, with
native provider marks, a short explanation, the host picker, **Enable Agents** and
brief access guidance. Codex and Claude Code use the native connection flow; Grok
uses a custom API. Put the Antigravity and external-client **Settings → MCP** link
below the setup card, as unboxed supporting text within the same sidebar.
These marks do not advertise additional native runtimes. Reuse the shared icon
renderer, with locally bundled Grok and Antigravity assets. Use shared
`Tabs` for their local selection and keyboard behavior. Each example pairs compact
`illustration-color` artwork and a short request with three connected actions and an
outcome. Reuse `push-to-deploy`, `logs-monitoring` and `jobs-triggers`; keep outcome
icons neutral so the examples do not resemble live health status. Avoid oversized
marketing headlines, simulated chat bubbles and full-height vertical centering.
Switch the introduction and example content to columns based on their own available
width, so the layout also works beside the dashboard sidebar. No feature-card grid,
repeated onboarding steps or inactive automation toolbar.
Switching examples is local presentation only; it must not enable anything, start a
conversation or execute a task. Tabs support arrow keys, Home and End, with visible focus.
On small screens show the headline, native provider marks and setup action before the
preview. Keep the host picker beside setup; if no eligible host exists, link to server
setup. Mention the online host requirement in the automation example. Preserve the
shared permission review, grant submission and native connection flow. Preparing access
uses the same permissions-shaped skeleton before and during consent hydration; show
failures with Retry. No changes to access are implied by visiting the introduction.
The composer grows with its draft up to a bounded height, has no manual
resize handle or focus ring, and groups agent/model selection beside Send or Stop.
Use the translucent card surface (`bg-card/80`) with `backdrop-blur-xl` on the
composer so content scrolling beneath it stays softly blurred while text and controls stay sharp.
The opening prompt has room to compose; after sending, the conversation composer
returns to a medium-height, two-line text area with compact vertical padding and a
short follow-up placeholder.
Clear the text and attachment previews immediately on Send, before waiting for the
server. Restore the exact draft and images if submission fails, preserving the retry
identity; a delayed response must never replace a different chat's draft. Empty fields
reset their measured height and scroll position, and stay the same size after the reply
ends. On touch screens, keep the controls on one row, allowing the model label to truncate. Provider and
model selectors use compact 12px chevrons, content-sized widths and 13px labels. Sent
messages use fully rounded 24px bubbles. Replies use 17px body text on desktop and 16px
on mobile, with roomy line spacing and a clear heading hierarchy. On touch
devices, Enter inserts a newline; on desktop, Shift + Enter inserts a newline.
Allow selecting another model from the same connected agent between turns, keeping
the conversation and its approved access. Image-capable agents expose an attachment
button plus paste and drop; show removable local previews above the draft. Send images
with the ordinary turn, using Mindwire's conversation-bound uploads on the agent host.
Do not accept arbitrary filesystem paths or remote image URLs. Keep the composer and
Send/Stop usable on small screens. Do not add inactive placeholder controls.

Use Streamdown's bounded word animation for live Markdown, without a second parsing
or artificial typing queue. Completed messages do not replay their animation. Thinking
expands inline; live tool steps retain their domain icon and a subtle activity indicator.
Show the submitted message and an animated Sending indicator immediately, including while
the first conversation is being created. Keep activity visible through the first snapshot
and between response chunks until the turn finishes; existing response text is not proof
that the agent has finished. Live thinking/tool indicators replace the generic Working
indicator. The stop control uses a small solid square. Smooth scrolling follows
new content until the user scrolls up; **Latest messages** resumes following. Respect
reduced motion for text, loading indicators and scrolling.
Give **Latest messages** the composer's frosted surface (`bg-card/80` and `backdrop-blur-xl`)
with a subtle shadow so transcript text cannot visually overlap its label.

Keep the chat header to a single identity row: assistant/agent name and its role.
Character avatars belong in the switcher and picker, including during loading.
Conversation titles belong in history; the header may retain the title as a
tooltip, without a second subtitle row. During a conversation, float the composer
above the transcript with a subtle background fade. The transcript keeps the full
available height; measure the composer to reserve end padding and position Latest
messages above it. Growing the draft must not resize the transcript's scrollport.

Use the shared `assistant` AI icon for the platform. Identify harnesses as
**Codex** and **Claude Code** with their native `codex` and `claude` catalog marks
in provider selection, connections, history and settings. Use the shared provider
labels; do not rename Codex to ChatGPT or rewrite native authentication prompts.
A native sign-in option may still say “Sign in with ChatGPT.” Codex reuses the shared monochrome ChatGPT/OpenAI mark; keep Claude Code’s original terracotta mark without inversion or added brand tints. Default Codex to browser sign-in on the local Desktop host and device-code sign-in on Cloud and remote hosts, using the methods advertised by the API. Explain the selected flow beside its sign-in action.
Show connections inline in the chat area when setup is needed or the user opens
**AI connections**. Keep the workspace header and navigation in place. Offer every
supported provider, Custom API and saved custom models in the same layout, with
one visible detail panel and all advertised sign-in methods as selectable buttons.
Use one heading and one connection surface. Show each provider's name and mark only
in the compact selector; do not repeat them as a second header inside its form.
Keep connection status in the selector and host information in the footer.
Use the shared connection forms in settings and agent-editor dialogs as well.
Custom API setup reuses the native agent's setup control and installation polling.
An absent agent is a setup state, not an outdated runtime. Preserve connection inputs
while setup runs, and offer an update hint only after an available agent reports
that custom API support is missing.
Preserve unfinished sign-in forms when switching providers or returning to chat;
hidden content must not capture keyboard focus. Identify the connection host.
Using a different connection from an existing conversation opens a fresh chat;
it never changes that conversation's provider or approved access. Keep permission
review and the audit trail in the header menu.

Use the shared assistant illustration for a conversation whose access has changed,
with a compact heading, explanation and **New chat** action. New chat retains an
available specialist; a removed or archived specialist falls back to the general
assistant with current approved access. Agent and automation navigation empty states
use quiet action rows aligned with populated items: a small outlined plus, the setup
action and one short supporting line. Keep them borderless at rest; use the same hover
and focus treatment as navigation rows. Omit promotional headings, separate CTA pills,
zero counts and duplicate creation controls while the section is empty.
Keep loading and fetch failures distinct from an empty list.

Agent and automation creation and configuration use the same inset right drawer with a 6px blurred backdrop and a short slide
transition. Use the existing theme surfaces and respect reduced motion. Browse agents,
recent chats and templates in one column; expand the same drawer to the available
screen width to edit instructions and the shared access editor in two equal columns.
Keep its header and save actions visible while the content scrolls. On small screens,
stack the form and access editor. Agent details use an **Open chat** action that opens
the normal assistant composer; do not embed another task composer in the drawer.
Give each agent an original selectable flat character from `BotAvatarArtwork.tsx`:
distinct colored silhouettes with small ink-colored eyes, including soft wedges,
cushions, diamonds, ovals and stepped heads. Use broad, smooth curves with similar
visual weight at 36px. Vary the face position and simple expressions within a consistent
eye style. The reference establishes the simplicity of the idea, not specific characters.
Avoid scalloped flower shapes, literal object silhouettes and extra facial features.
Use transparent SVG artwork without gradients,
shadows, surface texture, mechanical details or a surrounding avatar tile. Keep
the surrounding UI on theme tokens. The compact four-column picker shows all 16
characters with names and a selection check. Reserve the mint pebble for the general
assistant's default. Resolve a specialist's default `bot` ID through `agent-avatar.ts`
using its stable agent ID, never its name or list position; existing default agents
therefore have varied appearances without rewriting their configuration. New editor
drafts choose and save a concrete character so the preview matches the saved avatar.
Explicit character choices always win. Save the chosen ID through the agent API and
show the same avatar in agent lists, empty chat introductions, automation choices
and tool results. An avatar-only change must not interrupt its work. Use bot and workflow icons for agents and
automations in the navigation column. Keep Connections in the top-right overflow menu
with the plug icon, not as a separate toolbar button. Settings → Assistant also opens the same
connection dialog.
Opening or drilling into agents preserves the underlying chat, draft and automation form.
Agent links from tool results use the same drawer. Close, backdrop and Escape dismiss it
and return focus to the opener; nested pickers and dialogs handle Escape first. Deep links
open the corresponding drawer view. **Create automation** opens the shared automation
form directly from the navigation column; overview and edit links use the same drawer.
Keep its title and save/cancel actions visible around a scrolling form. An agent opened
from an automation sits above that unfinished form within the same drawer; hide the
form from keyboard navigation while preserving its values. Closing the agent returns
to the automation; closing the automation restores the original chat or overview.
Opening setup never creates or enables a flow. Existing automation steps remain editable
inline through the same form, with the same permission review and paused defaults.
After saving an agent or flow, reload any open activation review and clear its previous
approval so the user reviews the current saved settings.

**Enable assistant** opens an inline dialog that reuses the MCP authorization form,
permission templates, resource picker and permission summary. Use Assistant wording
in this surface; keep the same consent submission, grant checks and OAuth exchange.
Keep the actions visible below the dialog's scrolling body, including on short or
mobile screens. The workspace is fixed to where enabling began. Canceling must not
enable the assistant or start an agent. Permission editing also reuses the shared editor.

When a successful permission-request tool result belongs to the current assistant
connection, show an **Access requested** card in the conversation. Explain the
reason and requested access as plain text, with **Review permissions** as the
only action. Opening it loads current permissions into the shared editor; never
turn model suggestions into preselected grants. Keep Save and Cancel visible on
short screens. Cancel leaves access unchanged; saving changed permissions requires
a new conversation. When the server reports changed access, retire the old request
and offer **Continue in new chat** with the last user message as an editable draft.
Never replay a denied action on save, or claim the requested access was approved.
Refresh this state when returning from Settings or another tab. Model text and
unrelated tool output cannot create this card.

Automation activation uses a compact **Review & enable** result in chat. Expanding
loads the current saved flows and shows their apps, triggers, response modes, allowed
actions and run limits. **Enable & continue** approves those exact revisions through
the normal user-session API, then sends the observed result into the same conversation.
Automatic fixes require an explicit checkbox. Recheck current permissions and reject
stale revisions atomically; never grant access or resume unrelated globally paused flows.
If continuation fails after activation, keep the enabled result and offer Continue,
without repeating activation. Model text alone cannot create an approval control.

Tool activity uses compact, domain-specific icons and explicit running, completed,
failed or stopped states. Open a call to inspect its result, request and returned
data; group repeated calls and select each one inside the shared details dialog.
Routine reads show their returned item count in that activity control. Keep lists,
individual lookup results and empty-state explanations inside the inspector; do not
append a resource card for every lookup to the conversation.
Preserve native tool discovery in saved conversations, including Code Mode activity.
When native MCP actions are present, keep their orchestration wrappers in the inspector
instead of adding duplicate action chips. Keep every write's result visible; repeated
reads may share their latest observation.
Automation results share one compact collection, collapsed by default, with the name or count
and a small workflow icon. Expand it to show the shared fixed-step summary for each distinct saved ID;
collapse removes the previews again. Never fill the transcript with canvases from incidental
tool calls. Keep Review flow and per-item tool details inside the expanded result.
Show actual names, triggers, agents, response policy and notification destinations from returned
configuration. Merge repeated write receipts for the same flow, retaining every call in the inspector.
Resolve ID-only receipts on expansion through the workspace-scoped automation API; never invent saved state from
tool arguments. Review flow opens the regular editor and never enables or runs it.
Show actual deployment requests with a live-progress link; a completed restart tool
does not mean health recovery is verified. A successful chat-app setup offer may open
the existing connection form inline, with the provider and bot role preselected. Check
the current user's management access and the returned workspace before showing the form;
close it on a scope change. Credentials are entered only in that form. Tool output cannot
supply executable actions or arbitrary navigation destinations.
Successful writes may show inline resource receipts. Keep creation and deployment
links visible, and preserve explicit setup and approval controls. Read-only app,
server, deployment, service and repository results open from their tool activity.
Use returned identities to build existing OpenShip routes, never result-supplied
URLs or commands. **Import** opens the regular deployment wizard for review; it
does not create or deploy on click. Unknown tool output remains inspectable as data.
Show only observed state: a connected server is not proof that its workloads are
healthy, and an accepted deployment is not a successful deployment. Keep long data
inside the inspector's scroll area and restore keyboard focus to its opener.

## Chat apps

Chat connectors live in Settings → Chat apps and are linked from the assistant settings menu.
Bots connect directly through OpenShip; do not ask for an assistant host or show daemon
requirements in bot setup. Mindwire is used only by the separately enabled assistant.
Use shared ChannelLogo provider marks and ordinary filled form controls. Separate workspace bot
installation from each sender's own account consent. New connectors are paused. Account linking
reuses McpAuthorizationForm with chat-specific copy and finishes with an expiring verification
command sent by the original sender. Keep deployment confirmations in the chat conversation,
show private log links instead of log contents, and explain shared-conversation visibility for
Telegram and Teams at setup. These commands do not require the assistant to be enabled.
Default Slack, Discord and Telegram setup to direct outbound connections. Show only
the credentials required by the selected transport, with live connection/retry status
in saved cards. Webhook URLs appear only for webhook connections. Explain Teams' public
HTTPS requirement beside its setup rather than implying all Desktop bots need exposure.
The connection dialog uses a wide landscape layout. Keep the connection name, credentials and
destination IDs in the left column. Put the two compact bot options in a settings card on the
right, with transport in a Connection settings disclosure below them. Show OpenShip and the
connection method in its summary. Open it initially when Teams needs endpoint guidance. Stack the columns on mobile.
Keep one scrolling body with a visible Save footer. Give bot and Socket Mode tokens full-width,
readable text fields, disable autocorrect/spellcheck, and show where to find each value directly
below its field. Signing/client/webhook secrets remain separate password fields. Use a single-line
input for comma-separated destination IDs with a visible 20-destination limit. Normalize pasted
multiline lists to commas and deduplicate before submitting. Bot setup has no assistant-host picker.

Settings owns the page header; do not repeat a Chat apps title above the provider cards.
Give each provider its own setup-guide link, including inside the connection dialog. Use a
full-width connection area with a neutral layered-card illustration and three short setup
steps when empty. Keep failures distinct from an empty connection list. Place the complete
command reference below connections, with shared Tabs for assistant, projects, deployments and account
commands, copy actions and an expandable example. Derive syntax and descriptions from the
same `@repo/commands` catalog used by CLI project syntax, chat parsing and help; avoid a narrow command sidebar.

Connection cards show a compact status header, an account-linking row and an optional personal
assistant row. Put setup details behind **Settings** and secondary account/removal actions in
the shared menu. Reuse the wide connection form for editing name, roles, allowed destinations,
connection method and credentials. Saved credentials are never returned: blank retains them;
a new value replaces them. The provider remains bound to the connection. Settings saves
use one revision-checked update; a provider update failure pauses the bot.
Offer two compact checkboxes, **Assistant** and **Control plane**, with either or both selectable.
Require at least one before saving. Selecting Assistant is the workspace's permission to offer
assistant conversations; do not repeat it as another switch on the card. Each linked person must
still choose **Connect my assistant** and use their own connected provider and approved Assistant
access. Chat permissions remain separate. Show setup help if no agent is connected and keep
personal disconnect available when the bot or its Assistant option is disabled. Existing bots
with assistant conversations off require an explicit settings save; never silently enable them.
Separate bot registrations can keep assistant chat and commands apart. The account-link command
replies with only its URL; consent and sender verification use the existing permission dialog.
Chat-origin conversations keep the ordinary composer and a short continuation hint. History,
questions and permission review use the same components as dashboard conversations.
The command reference includes history, resume, current chat, new and stop controls.
Keep native menu setup in the connection's **Native commands** menu action. Show the same
role-filtered catalog, with one refresh action for Telegram and Discord. For Slack, provide
copyable slash-command entries to merge into its app manifest, preserving its other settings.
Keep the dialog footer visible on short screens. Menus never replace account consent or
operation confirmations.

Chat replies follow the authenticated user’s dashboard language. Persist that personal preference
without overwriting other settings. Account-link instructions and the URL are separate messages.
Telegram uses a compact welcome menu, project/action buttons and a distinct confirmation;
keep the text commands available for other providers. Buttons preserve the normal consent path.

## Routing and visitor pages

Domains & Routes uses the shared project section tabs: Domains, Routing, Access,
Pages & maintenance, and Proxy. Keep rewrites and URL behavior in Routing; network
rules and hostname sign-in controls belong in Access. Server-wide defaults live in
Servers → Edge pages and use the same HTML library/editor as project overrides.

Use semantic status colors for protection: a colored lock means confirmed active,
warning means pending, and a failed read stays unknown. A saved hostname’s lock links
to Access with that hostname selected in the URL. Keep sign-in method and password
controls inline; custom HTML sits beside them when there is enough width. The deployment
wizard uses the same editor in a wider dialog so it retains its unfinished deployment.
Destructive removal requires confirmation. Put scope details in a disclosure rather
than a large footer.

Proxy groups stack vertically, with two columns of fields within each group when the
container is wide enough. Technical directive names use the shared disclosure control.
Virtual routes uses the `edge-routing` illustration with `illustration-color` for its
empty state and a single Add route action, moving that action into the header once
routes exist.

HTML editors share upload, source and sandboxed preview controls. A file is authored
once and assigned to maintenance, error statuses or the server’s default address page.
Show inheritance explicitly when a hostname uses project defaults. Preserve drafts
on failure and distinguish saved intent from confirmed edge application. A failed
initial read must not open an editable empty configuration.
Edge pages loading uses section-shaped skeletons for the scope, maintenance control,
HTML library and error assignments, with neutral foreground placeholders visible in
every theme and motion-safe animation. Keep loaded settings visible but disabled
while reloading; initial read failures use `ConnectionNotice` with Retry.
