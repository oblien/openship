/**
 * Single source of truth for every API endpoint path.
 *
 * All route strings live here - never hardcode paths in components,
 * hooks, or context files. Import from `@/lib/api` instead.
 */

import { SOURCE_UPLOAD } from "@repo/core";

export const endpoints = {
  instance: {
    status: "system/instance",
    action: (action: "preflight" | "offer" | "move" | "provision" | "resume" | "cancel" | "pair" | "connect" | "disconnect" | "return") => `system/instance/${action}`,
  },
  /* ---------------------------------------------------------------- */
  /*  Projects                                                        */
  /* ---------------------------------------------------------------- */
  projects: {
    home: "projects/home",
    item: (id: string | number) => `projects/${id}`,
    local: "projects/local",
    scan: "projects/scan",
    import: "projects/import",
    info: (id: string | number) => `projects/${id}/info`,
    environments: (id: string | number) => `projects/${id}/environments`,
    options: (id: string | number) => `projects/${id}/options`,
    portCheck: (id: string | number) => `projects/${id}/port-check`,
    outputCheck: (id: string | number) => `projects/${id}/output-check`,
    toggle: (id: string | number, action: "enable" | "disable") => `projects/${id}/${action}`,
    retryRouting: (id: string | number) => `projects/${id}/routing/retry`,
    pendingActions: (id: string | number) => `projects/${id}/pending-actions`,
    edgeStatus: (id: string | number) => `projects/${id}/routing/edge-status`,
    clearCache: (id: string | number) => `projects/${id}/clear-cache`,
    workspaceMovePreview: (id: string | number) => `projects/${id}/transfer/workspace/preview`,
    workspaceMove: (id: string | number) => `projects/${id}/transfer/workspace`,
    clearBuild: (id: string | number) => `projects/${id}/clear-build`,
    incidents: (id: string | number) => `projects/${id}/incidents`,
    edgeConfig: (id: string | number) => `projects/${id}/edge-config`,
    routeRules: (id: string | number) => `projects/${id}/route-rules`,
    routeRule: (id: string | number, ruleId: string) => `projects/${id}/route-rules/${ruleId}`,
    deploymentSession: (id: string | number) => `projects/${id}/deployment-session`,
    connect: (id: string | number) => `projects/${id}/connect`,
    connections: (id: string | number) => `projects/${id}/connections`,
    storage: (id: string | number) => `projects/${id}/storage`,
    connection: (id: string | number, linkId: string) => `projects/${id}/connections/${linkId}`,
    env: (id: string | number) => `projects/${id}/env`,
    // GH-1836: POST { keys } — real (unmasked) values for named keys in the
    // shared (project-level) environment store.
    envReveal: (id: string | number) => `projects/${id}/env-reveal`,
    git: (id: string | number) => `projects/${id}/git`,
    gitLink: (id: string | number) => `projects/${id}/git/link`,
    releaseImageSource: (id: string | number) => `projects/${id}/release-image-source`,
    branches: (id: string | number) => `projects/${id}/branches`,
    branch: (id: string | number) => `projects/${id}/branch`,
    autoDeploy: (id: string | number) => `projects/${id}/auto-deploy`,
    webhookDomain: (id: string | number) => `projects/${id}/webhook-domain`,
    incomingWebhooks: (id: string | number) => `projects/${id}/incoming-webhooks`,
    incomingWebhook: (id: string | number, hookId: string) =>
      `projects/${id}/incoming-webhooks/${hookId}`,
    incomingWebhookRotate: (id: string | number, hookId: string) =>
      `projects/${id}/incoming-webhooks/${hookId}/rotate`,
    webhookDeliveries: (id: string | number) => `projects/${id}/webhook-deliveries`,
    incomingWebhookDeliveries: (id: string | number, hookId: string) =>
      `projects/${id}/incoming-webhooks/${hookId}/deliveries`,
    resources: (id: string | number) => `projects/${id}/resources`,
    rollbackCapacity: (id: string | number) => `projects/${id}/rollback-capacity`,
    cloneToken: (id: string | number) => `projects/${id}/clone-token`,
    sleepMode: (id: string | number) => `projects/${id}/sleep-mode`,
    deployments: (id: string | number) => `projects/${id}/deployments`,
    logs: (id: string | number) => `projects/${id}/logs`,
    roles: (id: string | number) => `projects/${id}/roles`,
    logsStream: (id: string | number) => `projects/${id}/logs/stream`,
    serverLogsRecent: (id: string | number) => `projects/${id}/server-logs/recent`,
    serverLogsStreamToken: (id: string | number) => `projects/${id}/server-logs/stream-token`,
    serverLogsStream: (id: string | number) => `projects/${id}/server-logs/stream`,
    ensure: "projects/ensure",
    folderSession: "projects/folder/session",
    folderStatic: "projects/folder/static",
    folderScan: (sessionId: string) => `projects/folder/scan/${sessionId}`,
    // #336: POST { service, keys } — real (unmasked) values for one folder-scan
    // service's named keys.
    folderUpload: SOURCE_UPLOAD.path,
  },

  /* ---------------------------------------------------------------- */
  /*  Apps (one-click catalog installs)                               */
  /* ---------------------------------------------------------------- */
  apps: {
    catalog: "apps/catalog",
    catalogEntry: (id: string) => `apps/catalog/${id}`,
    catalogHostFit: (id: string) => `apps/catalog/${id}/host-fit`,
    install: "apps",
    custom: "apps/custom",
    customEntry: (appId: string) => `apps/custom/${appId}`,
    settings: (projectId: string | number) => `projects/${projectId}/app-settings`,
    connection: (projectId: string | number) => `projects/${projectId}/app-connection`,
  },

  /* ---------------------------------------------------------------- */
  /*  Services (compose / multi-service projects)                     */
  /* ---------------------------------------------------------------- */
  services: {
    list: (projectId: string | number) => `projects/${projectId}/services`,
    create: (projectId: string | number) => `projects/${projectId}/services`,
    get: (projectId: string | number, serviceId: string) =>
      `projects/${projectId}/services/${serviceId}`,
    volumeSizes: (projectId: string | number, serviceId: string) =>
      `projects/${projectId}/services/${serviceId}/volume-sizes`,
    update: (projectId: string | number, serviceId: string) =>
      `projects/${projectId}/services/${serviceId}`,
    delete: (projectId: string | number, serviceId: string) =>
      `projects/${projectId}/services/${serviceId}`,
    sync: (projectId: string | number) => `projects/${projectId}/services/sync`,
    containers: (projectId: string | number) => `projects/${projectId}/services/containers`,
    start: (projectId: string | number, serviceId: string) =>
      `projects/${projectId}/services/${serviceId}/start`,
    stop: (projectId: string | number, serviceId: string) =>
      `projects/${projectId}/services/${serviceId}/stop`,
    restart: (projectId: string | number, serviceId: string) =>
      `projects/${projectId}/services/${serviceId}/restart`,
    applyEnvironment: (projectId: string | number, serviceId: string) =>
      `projects/${projectId}/services/${serviceId}/apply-env`,
    driftAccept: (projectId: string | number, serviceId: string) =>
      `projects/${projectId}/services/${serviceId}/drift/accept`,
    driftKeep: (projectId: string | number, serviceId: string) =>
      `projects/${projectId}/services/${serviceId}/drift/keep`,
    logs: (projectId: string | number, serviceId: string) =>
      `projects/${projectId}/services/${serviceId}/logs`,
    logsStream: (projectId: string | number, serviceId: string) =>
      `projects/${projectId}/services/${serviceId}/logs/stream`,
    envGet: (projectId: string | number, serviceId: string) =>
      `projects/${projectId}/services/${serviceId}/env`,
    environment: (projectId: string | number, serviceId: string) =>
      `projects/${projectId}/services/${serviceId}/environment`,
    envSet: (projectId: string | number, serviceId: string) =>
      `projects/${projectId}/services/${serviceId}/env`,
    // #336: POST { keys } — real (unmasked) values for the named keys only.
    envReveal: (projectId: string | number, serviceId: string) =>
      `projects/${projectId}/services/${serviceId}/env-reveal`,
  },

  /* ---------------------------------------------------------------- */
  /*  Deploy / Build                                                  */
  /* ---------------------------------------------------------------- */
  deploy: {
    list: "deployments",
    delete: (id: string) => `deployments/${id}`,
    reject: (id: string) => `deployments/${id}/reject`,
    keep: (id: string) => `deployments/${id}/keep`,
    skipPortCheck: (id: string) => `deployments/${id}/skip-port-check`,
    rollback: (id: string) => `deployments/${id}/rollback`,
    restorePlan: (id: string) => `deployments/${id}/restore-plan`,
    cancel: (id: string) => `deployments/${id}/cancel`,
    prepare: "deployments/prepare",
    buildAccess: "deployments/build/access",
    buildStart: (id: string) => `deployments/${id}/build`,
    buildStatus: (id: string) => `deployments/${id}/build`,
    buildRedeploy: (id: string) => `deployments/${id}/redeploy`,
    sslStatus: "deployments/ssl/status",
    sslRenew: "deployments/ssl/renew",
    buildRespond: (id: string) => `deployments/${id}/build/respond`,
  },

  /* ---------------------------------------------------------------- */
  /*  Domains                                                          */
  /* ---------------------------------------------------------------- */
  domains: {
    preview: "domains/preview",
    byId: (id: string) => `domains/${encodeURIComponent(id)}`,
    verify: (id: string) => `domains/${encodeURIComponent(id)}/verify`,
    verifySsl: (id: string) => `domains/${encodeURIComponent(id)}/verify-ssl`,
    certificate: (id: string) => `domains/${encodeURIComponent(id)}/certificate`,
    primary: (id: string) => `domains/${encodeURIComponent(id)}/primary`,
    records: (id: string) => `domains/${encodeURIComponent(id)}/records`,
    dnsPlan: (id: string) => `domains/${encodeURIComponent(id)}/dns/plan`,
    dnsApply: (id: string) => `domains/${encodeURIComponent(id)}/dns/apply`,
  },

  /* ---------------------------------------------------------------- */
  /*  DNS (Provider credentials & zones)                              */
  /* ---------------------------------------------------------------- */
  /* ---------------------------------------------------------------- */
  /*  Credentials (third-party secrets: registry logins, DNS tokens)  */
  /* ---------------------------------------------------------------- */
  credentials: {
    providers: "credentials/providers",
    list: "credentials",
    byId: (id: string) => `credentials/${encodeURIComponent(id)}`,
    verify: (id: string) => `credentials/${encodeURIComponent(id)}/verify`,
  },

  dns: {
    providers: "dns/providers",
    credentials: "dns/credentials",
    credentialById: (id: string) => `dns/credentials/${encodeURIComponent(id)}`,
    inspectRoute: "dns/inspect-route",
    verifyZone: "dns/verify-zone",
  },

  /* ---------------------------------------------------------------- */
  /*  Jobs (self-hosted scheduled tasks)                              */
  /* ---------------------------------------------------------------- */
  jobs: {
    list: "jobs",
    triggerEvents: "jobs/trigger-events",
    backupSchedules: "jobs/backup-schedules",
    detail: (key: string) => `jobs/${encodeURIComponent(key)}`,
    update: (key: string) => `jobs/${encodeURIComponent(key)}`,
    runs: (key: string) => `jobs/${encodeURIComponent(key)}/runs`,
    run: (key: string) => `jobs/${encodeURIComponent(key)}/run`,
    runDetail: (runId: string) => `jobs/runs/${encodeURIComponent(runId)}`,
    runStream: (runId: string) => `jobs/runs/${encodeURIComponent(runId)}/stream`,
  },

  actions: {
    workflows: "actions/workflows",
    workflow: (id: string) => `actions/workflows/${encodeURIComponent(id)}`,
    runs: "actions/runs",
    run: (id: string) => `actions/runs/${encodeURIComponent(id)}`,
    runners: "actions/runners",
    runner: (id: string) => `actions/runners/${encodeURIComponent(id)}`,
    events: (id: string) => `actions/jobs/${encodeURIComponent(id)}/events`,
    discover: "actions/discover",
    preview: "actions/preview",
  },

  /* ---------------------------------------------------------------- */
  /*  Personal access tokens                                          */
  /* ---------------------------------------------------------------- */
  tokens: {
    list: "tokens",
    item: (id: string) => `tokens/${encodeURIComponent(id)}`,
    mcpAuthorize: "tokens/mcp-authorize",
    mcpClients: "tokens/mcp-clients",
    mcpClient: (clientId: string) => `tokens/mcp-clients/${encodeURIComponent(clientId)}`,
  },

  /* ---------------------------------------------------------------- */
  /*  Permissions / resource grants                                   */
  /* ---------------------------------------------------------------- */
  permissions: {
    resources: "permissions/resources",
    grants: "permissions/grants",
    grant: (id: string) => `permissions/grants/${encodeURIComponent(id)}`,
    inviteWithGrants: "permissions/invite-with-grants",
  },

  /* ---------------------------------------------------------------- */
  /*  GitHub                                                          */
  /* ---------------------------------------------------------------- */
  github: {
    userHome: "github/home",
    orgRepos: (owner: string) => `github/orgs/${owner}/repos`,
    userRepos: "github/repos",
    cloneToken: (owner: string, repo: string) =>
      `github/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/clone-token`,
    repoBranches: (owner: string, repo: string) =>
      `github/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/branches`,
    /** Recursive path list, for the source-access path picker. */
    repoTree: (owner: string, repo: string) =>
      `github/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/tree`,
    status: "github/status",
    connect: "github/connect",
    connectRedirect: "github/connect/redirect",
    connectPoll: "github/connect/poll",
    installationClaim: "github/installations/claim",
    disconnect: "github/disconnect",
    instanceToken: "github/instance-token",
    sources: "github/sources",
    sourceManifest: "github/sources/manifest",
    sourceManifestConvert: "github/sources/manifest/convert",
    sourceManual: "github/sources/manual",
    source: (id: string) => `github/sources/${encodeURIComponent(id)}`,
    sourceVerify: (id: string) => `github/sources/${encodeURIComponent(id)}/verify`,
    sourceDefault: (id: string) => `github/sources/${encodeURIComponent(id)}/default`,
    sourceInstall: (id: string) => `github/sources/${encodeURIComponent(id)}/install`,
  },

  /* ---------------------------------------------------------------- */
  /*  Icons                                                           */
  /* ---------------------------------------------------------------- */
  icons: {
    search: "icons/search-icons",
  },

  /* ---------------------------------------------------------------- */
  /*  Image catalog (Oblien)                                          */
  /* ---------------------------------------------------------------- */
  images: {
    list: "images",
  },

  /* ---------------------------------------------------------------- */
  /*  AI                                                              */
  /* ---------------------------------------------------------------- */
  ai: {
    sessionList: "/ai/session/list",
  },

  /* ---------------------------------------------------------------- */
  /*  Analytics                                                       */
  /* ---------------------------------------------------------------- */
  analytics: {
    summary: "analytics",
    periods: "analytics/periods",
    overview: "analytics/overview",
    deployments: "analytics/deployments",
    usage: "analytics/usage",
    resources: "analytics/resources",
    usageHistory: "analytics/usage/history",
    usageStream: "analytics/usage/stream",
    geo: "analytics/geo",
    pathsCollection: "analytics/paths-collection",
    container: "analytics/container",
    dashboard: "analytics/dashboard",
    server: (serverId: string) => `analytics/server/${serverId}`,
    serverGeo: (serverId: string) => `analytics/server/${serverId}/geo`,
    serverLive: (serverId: string) => `analytics/server/${serverId}/live`,
  },

  /* ---------------------------------------------------------------- */
  /*  System (self-hosted only)                                       */
  /* ---------------------------------------------------------------- */
  system: {
    browse: "system/browse",
    settings: "system/settings",
    /** Vhosts the local edge serves that Openship no longer tracks. */
    edgeUntracked: "system/edge/untracked",
    edgeUntrackedRemove: "system/edge/untracked/remove",
    emailSettings: "system/settings/email",
    emailSettingsTest: "system/settings/email/test",
    onboarding: "system/onboarding",
    onboardingTestConnection: "system/onboarding/test-connection",
    testConnection: "system/test-connection",
    check: "system/check",
    install: "system/install",
    remove: "system/remove",
    installStream: "system/install/stream",
    installRespond: "system/install/respond",
    installSession: "system/install/session",
    monitorStream: "system/monitor/stream",
    servers: "system/servers",
    serverPurchaseProviders: "system/servers/purchase-providers",
    serverPurchaseLink: "system/servers/purchase-link",
    server: (id: string) => `system/servers/${id}`,
    serverReachability: (id: string) => `system/servers/${id}/reachability`,
    serverDeletionPreview: (id: string) => `system/servers/${id}/deletion-preview`,
    serverRateLimit: (id: string) => `system/servers/${id}/rate-limit`,
    serverPortsScan: (id: string) => `system/servers/${id}/ports/scan`,
    // Native-module versioning + migration (OpenResty, …)
    serverModules: (id: string) => `system/servers/${id}/modules`,
    serverModulesScan: (id: string) => `system/servers/${id}/modules/scan`,
    serverModuleApply: (id: string, module: string) =>
      `system/servers/${id}/modules/${module}/apply`,
    // Managed-container versioning (edge / mail images pinned to APP_VERSION)
    serverContainers: (id: string) => `system/servers/${id}/containers`,
    serverContainersScan: (id: string) => `system/servers/${id}/containers/scan`,
    serverContainerApply: (id: string, component: string) =>
      `system/servers/${id}/containers/${component}/apply/stream`,
    // Read-only siblings of the apply stream, for page-reload re-attach:
    // /session reports a running swap, /stream (GET) re-attaches to it.
    serverContainerApplySession: (id: string, component: string) =>
      `system/servers/${id}/containers/${component}/apply/session`,
    serverContainerApplyAttach: (id: string, component: string) =>
      `system/servers/${id}/containers/${component}/apply/stream`,
    containersBehind: () => `system/containers/behind`,
    // Actionable-issue rollup (edge down / absent-with-projects) for the dot + home
    containersIssues: () => `system/containers/issues`,
    // Global infra view (every server × component) + detect-only refresh
    allContainers: () => `system/containers`,
    allContainersScan: () => `system/containers/scan`,
    // Fleet bulk apply — server-derived targets, body only picks the intents
    allContainersApply: () => `system/containers/apply-all`,
    // Live fleet progress: queued/running applies + the ones that just settled
    allContainersApplying: () => `system/containers/applying`,
    // Per-server GitHub auth (self-hosted)
    serverGithub: (id: string) => `system/servers/${id}/github`,
    serverGithubConnect: (id: string) => `system/servers/${id}/github/connect`,
    serverGithubConnectPoll: (id: string) => `system/servers/${id}/github/connect/poll`,
    serverGithubToken: (id: string) => `system/servers/${id}/github/token`,
    serverGithubSshKey: (id: string) => `system/servers/${id}/github/ssh-key`,
    serverGithubDeployKeyMode: (id: string) => `system/servers/${id}/github/deploy-key-mode`,
    // Port-forward tunnels (desktop-only)
    tunnels: (serverId: string) => `system/servers/${serverId}/tunnels`,
    tunnelStart: (serverId: string, tunnelId: string) =>
      `system/servers/${serverId}/tunnels/${tunnelId}/start`,
    tunnelStop: (serverId: string, tunnelId: string) =>
      `system/servers/${serverId}/tunnels/${tunnelId}/stop`,
    tunnel: (serverId: string, tunnelId: string) =>
      `system/servers/${serverId}/tunnels/${tunnelId}`,
    migration: {
      preflight: "system/migration/preflight",
      start: "system/migration/start",
      startCloud: "system/migration/start-cloud",
      startTunnel: "system/migration/start-tunnel",
      switchBack: "system/migration/switch-back",
    },
    dataTransfer: {
      preview: "system/data-transfer/preview",
      directSession: "system/data-transfer/direct/session",
      directSend: "system/data-transfer/direct/send",
      directSendStream: "system/data-transfer/direct/send/stream",
      export: "system/data-transfer/export",
      import: "system/data-transfer/import",
      importSession: "system/data-transfer/import/session",
      importPreview: (sessionId: string) =>
        `system/data-transfer/import/session/${encodeURIComponent(sessionId)}/preview`,
      importChunk: (sessionId: string, index: number) =>
        `system/data-transfer/import/session/${encodeURIComponent(sessionId)}/chunk/${index}`,
      importFinalizeStream: (sessionId: string) =>
        `system/data-transfer/import/session/${encodeURIComponent(sessionId)}/finalize/stream`,
    },
  },

  /* ---------------------------------------------------------------- */
  /*  Mail server setup (self-hosted only)                            */
  /* ---------------------------------------------------------------- */
  mail: {
    steps: "mail/steps",
    status: "mail/status",
    servers: "mail/servers",
    forgetServer: (serverId: string) => `mail/servers/${encodeURIComponent(serverId)}`,
    scan: "mail/scan",
    adopt: "mail/adopt",
    setup: "mail/setup",
    cancelSetup: "mail/setup/cancel",
    acknowledgeDns: "mail/setup/dns-ack",
    acknowledgePtr: "mail/setup/ptr-ack",
    resetSetup: "mail/setup/reset",
    setPostmasterPassword: "mail/credentials/postmaster",
    health: (serverId: string) => `mail/health/${encodeURIComponent(serverId)}`,
    portsCheck: "mail/ports/check",
    portsResolve: "mail/ports/resolve",
    admin: {
      certificate: (serverId: string) => `mail/admin/${encodeURIComponent(serverId)}/certificate`,
      domains: (serverId: string) => `mail/admin/${encodeURIComponent(serverId)}/domains`,
      domain: (serverId: string, domain: string) =>
        `mail/admin/${encodeURIComponent(serverId)}/domains/${encodeURIComponent(domain)}`,
      domainDependents: (serverId: string, domain: string) =>
        `mail/admin/${encodeURIComponent(serverId)}/domains/${encodeURIComponent(domain)}/dependents`,
      domainDns: (serverId: string, domain: string) =>
        `mail/admin/${encodeURIComponent(serverId)}/domains/${encodeURIComponent(domain)}/dns`,
      domainDnsAcknowledge: (serverId: string, domain: string) =>
        `mail/admin/${encodeURIComponent(serverId)}/domains/${encodeURIComponent(domain)}/dns/acknowledge`,
      domainDnsPlan: (serverId: string, domain: string) =>
        `mail/admin/${encodeURIComponent(serverId)}/domains/${encodeURIComponent(domain)}/dns/plan`,
      domainDnsApply: (serverId: string, domain: string) =>
        `mail/admin/${encodeURIComponent(serverId)}/domains/${encodeURIComponent(domain)}/dns/apply`,
      pendingDomainDns: (serverId: string) =>
        `mail/admin/${encodeURIComponent(serverId)}/domains-dns/pending`,
      mailboxes: (serverId: string) => `mail/admin/${encodeURIComponent(serverId)}/mailboxes`,
      mailbox: (serverId: string, email: string) =>
        `mail/admin/${encodeURIComponent(serverId)}/mailboxes/${encodeURIComponent(email)}`,
      rotatePlatformMailbox: (serverId: string) =>
        `mail/admin/${encodeURIComponent(serverId)}/platform-mailbox/rotate`,
      aliases: (serverId: string) => `mail/admin/${encodeURIComponent(serverId)}/aliases`,
      alias: (serverId: string, id: number) =>
        `mail/admin/${encodeURIComponent(serverId)}/aliases/${id}`,
      inboundRules: (serverId: string) =>
        `mail/admin/${encodeURIComponent(serverId)}/inbound-rules`,
      inboundRule: (serverId: string, ruleId: string) =>
        `mail/admin/${encodeURIComponent(serverId)}/inbound-rules/${encodeURIComponent(ruleId)}`,
      inboundRulesTest: (serverId: string) =>
        `mail/admin/${encodeURIComponent(serverId)}/inbound-rules/test`,
      stats: (serverId: string) => `mail/admin/${encodeURIComponent(serverId)}/stats`,
      dnsScan: (serverId: string) => `mail/admin/${encodeURIComponent(serverId)}/dns-scan`,
      relay: (serverId: string) => `mail/admin/${encodeURIComponent(serverId)}/relay`,
      backupPolicy: (serverId: string) =>
        `mail/admin/${encodeURIComponent(serverId)}/backup-policy`,
      backupRuns: (serverId: string) => `mail/admin/${encodeURIComponent(serverId)}/backup-runs`,
      testEmail: (serverId: string) => `mail/admin/${encodeURIComponent(serverId)}/test-email`,
      componentAction: (serverId: string, key: string, action: string) =>
        `mail/admin/${encodeURIComponent(serverId)}/components/${encodeURIComponent(key)}/${encodeURIComponent(action)}`,
      componentLogs: (serverId: string, key: string) =>
        `mail/admin/${encodeURIComponent(serverId)}/components/${encodeURIComponent(key)}/logs`,
      componentsRestartAll: (serverId: string) =>
        `mail/admin/${encodeURIComponent(serverId)}/components/restart-all`,
      fail2ban: (serverId: string) => `mail/admin/${encodeURIComponent(serverId)}/fail2ban`,
    },
    webmail: {
      targets: "mail/webmail/targets",
      deployProject: "mail/webmail/deploy-project",
      deployExternal: "mail/webmail/deploy-external",
    },
  },

  /* ---------------------------------------------------------------- */
  /*  Sandbox                                                         */
  /* ---------------------------------------------------------------- */
  sandbox: {
    resources: (id: string | number) => `sandbox/${id}/resources`,
  },

  /* ---------------------------------------------------------------- */
  /*  Provider imports and Docker migration                           */
  /* ---------------------------------------------------------------- */
  providerImport: {
    discover: "migration/providers/discover",
    inventory: "migration/providers/inventory",
    review: "migration/providers/review",
    import: "migration/providers/import",
    controls: "migration/providers/controls",
    change: "migration/providers/change",
    refresh: "migration/providers/refresh",
    unlink: "migration/providers/unlink",
  },
  dockerMigration: {
    sources: "migration/sources",
    testSource: "migration/sources/test",
    source: (id: string) => `migration/sources/${encodeURIComponent(id)}`,
    scan: "migration/scan",
    scanStream: "migration/scan/stream",
    revealEnv: "migration/reveal-env",
    adopt: "migration/adopt",
    reimport: "migration/reimport",
    repoCompose: "migration/repo-compose",
    preview: "migration/preview",
    migrate: "migration/migrate",
    /** Move a project we already own to another server (door B) — the run it starts is an
     *  ordinary migration run, so every id-addressed route above serves it too. */
    projectMove: "migration/project",
    migration: (id: string) => `migration/migrations/${id}`,
    cutover: (id: string) => `migration/migrations/${id}/cutover`,
    cancel: (id: string) => `migration/migrations/${id}/cancel`,
    respond: (id: string) => `migration/migrations/${id}/respond`,
    resume: (id: string) => `migration/migrations/${id}/resume`,
    cleanupTarget: (id: string) => `migration/migrations/${id}/cleanup-target`,
    active: "migration/active",
    runs: "migration/runs",
  },

  /* ---------------------------------------------------------------- */
  /*  Settings (user platform preferences)                            */
  /* ---------------------------------------------------------------- */
  settings: {
    get: "settings",
    upsert: "settings",
    buildMode: "settings/build-mode",
    routeStrategy: "settings/route-strategy",
    deployDefaults: "settings/deploy-defaults",
    cloneCredentials: "settings/clone-credentials",
    cloneStrategyPreference: "settings/clone-strategy-preference",
    forwardGit: "settings/forward-git",
  },

  /* ---------------------------------------------------------------- */
  /*  Audit log (activity feed, filter facets, recording switch)      */
  /* ---------------------------------------------------------------- */
  audit: {
    list: "audit",
    facets: "audit/facets",
    settings: "audit/settings",
  },

  /* ---------------------------------------------------------------- */
  /*  Notifications (channels, subscriptions, defaults, deliveries)   */
  /* ---------------------------------------------------------------- */
  notifications: {
    categories: "notifications/categories",
    channels: "notifications/channels",
    channel: (id: string) => `notifications/channels/${id}`,
    channelTest: (id: string) => `notifications/channels/${id}/test`,
    channelXAuthorize: (id: string) => `notifications/channels/${id}/x/authorize`,
    subscriptions: "notifications/subscriptions",
    subscription: (id: string) => `notifications/subscriptions/${id}`,
    defaults: "notifications/defaults",
    deliveries: "notifications/deliveries",
    unseenCount: "notifications/deliveries/unseen-count",
    markSeen: (id: string) => `notifications/deliveries/${id}/seen`,
  },

  /* ---------------------------------------------------------------- */
  /*  Updates (unified update scan + apply)                           */
  /* ---------------------------------------------------------------- */
  updates: {
    list: "updates",
    behind: "updates?behind=1",
    scan: "updates/scan",
    apply: (projectId: string) => `updates/${projectId}/apply`,
    runtime: (projectId: string) => `updates/${projectId}/runtime`,
    runtimeCheck: (projectId: string) => `updates/${projectId}/runtime/check`,
  },

  /* ---------------------------------------------------------------- */
  /*  Issues (org-wide feed over every check the system runs)         */
  /* ---------------------------------------------------------------- */
  issues: {
    open: "issues",
    resolved: "issues?status=resolved",
    clearHistory: "issues/history",
    summary: "issues/summary",
    health: "issues/health",
    healthScan: "issues/health/scan",
    rescan: "issues/rescan",
    rescanStatus: "issues/rescan/status",
  },

  /* ---------------------------------------------------------------- */
  /*  Cloud (Openship Cloud connection - local/self-hosted only)      */
  /* ---------------------------------------------------------------- */
  cloud: {
    disconnect: "cloud/disconnect",
    status: "cloud/status",
    connectFinalize: "cloud/connect-finalize",
    connectAuthorize: "cloud/connect-authorize",
  },

  /* ---------------------------------------------------------------- */
  /*  Interactive terminal (xterm.js ↔ WS ↔ ssh2 PTY)                */
  /* ---------------------------------------------------------------- */
  terminal: {
    ticket: "terminal/ticket",
    // The WebSocket path is constructed from getApiBaseUrl() with
    // protocol swap; see lib/api/terminal.ts buildTerminalWsUrl.
    wsPath: (serverId: string) => `terminal/ws/${serverId}`,
  },

  /* ---------------------------------------------------------------- */
  /*  Service terminal (xterm.js ↔ WS ↔ Docker exec OR Oblien shell) */
  /* ---------------------------------------------------------------- */
  serviceTerminal: {
    ticket: "services/terminal/ticket",
    wsPath: (serviceId: string) => `services/terminal/ws/${serviceId}`,
  },

  /* ---------------------------------------------------------------- */
  /*  Backup destinations (per-user)                                  */
  /* ---------------------------------------------------------------- */
  backupDestinations: {
    list: "backup-destinations",
    history: "backup-destinations/history",
    runs: (id: string) => `backup-destinations/${id}/runs`,
    create: "backup-destinations",
    get: (id: string) => `backup-destinations/${id}`,
    update: (id: string) => `backup-destinations/${id}`,
    delete: (id: string) => `backup-destinations/${id}`,
    preflight: (id: string) => `backup-destinations/${id}/preflight`,
    preflightDraft: "backup-destinations/preflight",
    usage: (id: string) => `backup-destinations/${id}/usage`,
  },

  /* ---------------------------------------------------------------- */
  /*  Billing (Oblien-managed — SaaS + local proxy)                  */
  /* ---------------------------------------------------------------- */
  billing: {
    namespaceLink: "billing/namespace-link",
    actions: "billing/actions",
    actionsPurchase: "billing/actions/purchase",
    actionsCheckout: "billing/actions/checkout",
    actionsResume: "billing/actions/checkout/resume",
    checkouts: "billing/checkouts",
    checkoutResume: "billing/checkout/resume",
    checkoutCancel: "billing/checkout/cancel",
    changePreview: "billing/subscription/change/preview",
    change: "billing/subscription/change",
    changeCancel: "billing/subscription/change/cancel",
    customQuote: "billing/subscription/quote",
    checkout: "billing/checkout",
    plans: "billing/plans",
    state: "billing/state",
    creditAlerts: "billing/credit-alerts",
    usage: "billing/usage",
    resources: "billing/resources",
    topupPacks: "billing/topup-packs",
    subscription: "billing/subscription",
    cancel: "billing/cancel",
    resume: "billing/resume",
    topup: "billing/topup",
    portal: "billing/portal",
  },

  /* ---------------------------------------------------------------- */
  /*  Backups (policies + runs)                                       */
  /* ---------------------------------------------------------------- */
  backups: {
    listPolicies: (projectId: string | number) => `projects/${projectId}/backup-policies`,
    createPolicy: (projectId: string | number) => `projects/${projectId}/backup-policies`,
    updatePolicy: (policyId: string) => `backup-policies/${policyId}`,
    deletePolicy: (policyId: string) => `backup-policies/${policyId}`,
    runNow: (policyId: string) => `backup-policies/${policyId}/run`,
    listRuns: (projectId: string | number) => `projects/${projectId}/backup-runs`,
    getRun: (runId: string) => `backup-runs/${runId}`,
    protectRun: (runId: string) => `backup-runs/${runId}/protect`,
    prepareRestore: (runId: string) => `backup-runs/${runId}/restore/prepare`,
    applyRestore: (restoreId: string) => `backup-restores/${restoreId}/apply`,
    cancelRestore: (restoreId: string) => `backup-restores/${restoreId}/cancel`,
    getRestore: (restoreId: string) => `backup-restores/${restoreId}`,
  },
} as const;
