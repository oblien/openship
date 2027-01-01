import { createChatAppsRepo } from "./chat-apps.repo";
export { type ChatAppConnection, type ChatAppIdentity } from "./chat-apps.repo";
import { createAssistantAgentsRepo } from "./assistant-agents.repo";
import { createAssistantRepo } from "./assistant.repo";
import { createAssistantAutomationsRepo } from "./assistant-automations.repo";
export { type AssistantRow, type AssistantConnectionRow, type AssistantOwner } from "./assistant.repo";
import { createManagementBillingRepo } from "./management-billing.repo";
import { createPullRequestPreviewRepo } from "./pull-request-preview.repo";
import { createIngressRepo } from "./ingress.repo";
export { createIngressRepo, type IngressConnection, type IngressHostname } from "./ingress.repo";
import { createCloudBuildActivityRepo } from "./cloud-build-activity.repo";
export { createCloudBuildActivityRepo, reserveCloudBuildActivity, type CloudBuildActivityIdentity, type CloudBuildResources } from "./cloud-build-activity.repo";
import { createClusterStorageRepo } from "./cluster-storage.repo";
import { createActionsRepo } from "./actions.repo";
import { createActionOidcRepo } from "./action-oidc.repo";
import { createActionStorageRepo } from "./action-storage.repo";
import { createActionBillingRepo } from "./action-billing.repo";
export {
  createActionsRepo,
  type ActionRunner,
  type ActionWorkflow,
  type ActionRun,
  type ActionJob,
} from "./actions.repo";
import { createCloudSupportRepo } from "./cloud-support.repo";
import { createCloudCustomerEmailRepo } from "./cloud-customer-email.repo";
import { createRateLimitRepo } from "./rate-limit.repo";
export { createCloudCustomerEmailRepo, type CloudCustomerEmailRepo, type CustomerEmail, type CustomerEmailInput, type CustomerPaymentEmail, type CustomerCancellationEmail } from "./cloud-customer-email.repo";
import { createCloudWorkspaceRepo } from "./cloud-workspace.repo";
export { createCloudWorkspaceRepo, type CloudWorkspace } from "./cloud-workspace.repo";
export {
  createCloudSupportRepo,
  type CloudSupportRepo,
  type CloudSupportTicket,
  type CloudSupportMessage,
} from "./cloud-support.repo";
export { createClusterStorageRepo, type ClusterStorageRecord } from "./cluster-storage.repo";
export { createUserRepo, type User, type NewUser } from "./user.repo";
export {
  createCloudDockerWorkspaceRepo,
  type CloudDockerWorkspace,
} from "./cloud-docker-workspace.repo";
export { createSessionRepo, type Session } from "./session.repo";
export { createAccountRepo, type Account } from "./account.repo";
export {
  createGitInstallationRepo,
  type GitInstallation,
  type NewGitInstallation,
} from "./git-installation.repo";
export {
  createGithubInstallStateRepo,
  type GithubInstallState,
  type NewGithubInstallState,
  type CreateInstallStateInput,
} from "./github-install-state.repo";
export { createGitSourceRepo, type GitSource, type NewGitSource } from "./git-source.repo";
export {
  createPersonalAccessTokenRepo,
  type PersonalAccessToken,
  type PublicPersonalAccessToken,
  type NewPersonalAccessToken,
  type CreatePatInput,
} from "./personal-access-token.repo";
export { createOAuthRepo } from "./oauth.repo";
export {
  createProjectGroupRepo,
  type ProjectGroup,
  type NewProjectGroup,
} from "./project-group.repo";
export {
  createProjectRepo,
  type Project,
  type NewProject,
  type EnvVar,
  type NewEnvVar,
} from "./project.repo";
export {
  createDeploymentRepo,
  type Deployment,
  type NewDeployment,
  type BuildSession,
  type NewBuildSession,
  type DeploymentResourceChanges,
  type DeploymentRoleChanges,
} from "./deployment.repo";
export { createDomainRepo, type Domain, type NewDomain } from "./domain.repo";
export { createDomainDnsChallengeRepo, type DomainDnsChallenge } from "./domain-dns-challenge.repo";
export {
  createDnsCredentialRepo,
  type DnsCredential,
  type NewDnsCredential,
} from "./dns-credential.repo";
export { createCredentialRepo, type Credential, type NewCredential } from "./credential.repo";
export { createRouteRuleRepo, type RouteRule, type NewRouteRule } from "./route-rule.repo";
export {
  createWebhookSourceRepo,
  type WebhookSource,
  type NewWebhookSource,
} from "./webhook-source.repo";
export {
  createIncomingWebhookRepo,
  type IncomingWebhook,
  type NewIncomingWebhook,
} from "./incoming-webhook.repo";
export {
  createSystemNoticeRepo,
  type SystemNotice,
  type NewSystemNotice,
} from "./system-notice.repo";
export {
  createUpdateStatusRepo,
  type UpdateStatus,
  type NewUpdateStatus,
} from "./update-status.repo";
export {
  createServerModuleStatusRepo,
  type ServerModuleStatus,
  type NewServerModuleStatus,
} from "./server-module-status.repo";
export {
  createServerContainerStatusRepo,
  type ServerContainerStatus,
  type NewServerContainerStatus,
  type ServerContainerComponent,
} from "./server-container-status.repo";
export {
  createEdgeTargetVerificationRepo,
  type EdgeTargetVerification,
  type NewEdgeTargetVerification,
} from "./edge-target-verification.repo";
export {
  createServiceIncidentRepo,
  incidentSeverity,
  type ServiceIncident,
  type NewServiceIncident,
} from "./service-incident.repo";
export {
  createCloudWebhookBindingRepo,
  type CloudWebhookBinding,
  type NewCloudWebhookBinding,
} from "./cloud-webhook-binding.repo";
export {
  createWebhookDeliveryRepo,
  type WebhookDelivery,
  type NewWebhookDelivery,
  type WebhookDeliveryInput,
  type WebhookDeliveryResult,
} from "./webhook-delivery.repo";
export {
  createServiceRepo,
  normalizeRoutingFields,
  normalizeComposeRoutingFields,
  toComposeSpec,
  composeSpecsEqual,
  composeValuesEqual,
  reconcileComposeSpec,
  unresolvedComposeEnvironmentKeys,
  composeSpecDiff,
  type Service,
  type NewService,
  type ServiceDeployment,
  type NewServiceDeployment,
} from "./service.repo";
export {
  createServiceDeploymentRepo,
  type ServiceDeploymentStatus,
} from "./service-deployment.repo";
export { createSettingsRepo, type UserSettings, type NewUserSettings } from "./settings.repo";
export {
  createInstanceSettingsRepo,
  type InstanceSettings,
  type NewInstanceSettings,
} from "./instance-settings.repo";
export { createServerRepo, type Server, type ConnectedServer, type NewServer } from "./server.repo";
export {
  createServerClusterRepo,
  type ServerClusterRecord,
  type ClusterVerificationRecord,
  type ManagedNetworkOperationRecord,
} from "./server-cluster.repo";
export {
  createNetworkPreparationRepo,
  type NetworkPreparationRecord,
} from "./network-preparation.repo";
export {
  createServerGithubAuthRepo,
  type ServerGithubAuth,
  type NewServerGithubAuth,
} from "./server-github-auth.repo";
export {
  createGithubDeployKeyRepo,
  type GithubDeployKey,
  type NewGithubDeployKey,
} from "./github-deploy-key.repo";
export {
  createServerTunnelRepo,
  type ServerTunnel,
  type NewServerTunnel,
} from "./server-tunnel.repo";
export { createMailServerRepo, type MailServer, type NewMailServer } from "./mail-server.repo";
export {
  createMailInboundRepo,
  type MailInboundRule,
  type NewMailInboundRule,
  type MailInboundScope,
} from "./mail-inbound.repo";
export {
  createAnalyticsRepo,
  type ServerAnalyticsRow,
  type NewServerAnalytics,
  type ServerAnalyticsGeoRow,
  type NewServerAnalyticsGeo,
} from "./analytics.repo";
export {
  createResourceUsageRepo,
  type ResourceUsageRow,
  type NewResourceUsage,
} from "./resource-usage.repo";
export {
  createServerUsageRepo,
  type ServerUsageRow,
  type NewServerUsage,
} from "./server-usage.repo";
export {
  createTerminalSessionRepo,
  type TerminalSession,
  type NewTerminalSession,
  type TerminalExitReason,
} from "./terminal-session.repo";
export {
  createServiceTerminalSessionRepo,
  type ServiceTerminalSession,
  type NewServiceTerminalSession,
} from "./service-terminal-session.repo";
export {
  createCloudHandoffCodeRepo,
  type HandoffUserData,
  type HandoffCodeRow,
} from "./cloud-handoff-code.repo";
export {
  createBackupDestinationRepo,
  createBackupPolicyRepo,
  createBackupRunRepo,
  createBackupRestoreRepo,
  type BackupDestination,
  type NewBackupDestination,
  type BackupPolicy,
  type NewBackupPolicy,
  type BackupRun,
  type NewBackupRun,
  type BackupRestore,
  type NewBackupRestore,
  type BackupRunStatus,
  type BackupRestoreStatus,
  type PolicyLastRunSummary,
} from "./backup.repo";
export {
  createDockerMigrationRunRepo,
  type DockerMigrationRun,
  type DockerMigrationRunSummary,
  type NewDockerMigrationRun,
  type DockerMigrationStatus,
} from "./docker-migration.repo";
export { createMemberRepo, type Member, type MemberRole } from "./member.repo";
export { createInvitationRepo, type Invitation } from "./invitation.repo";
export { createAuditEventRepo, type AuditEvent, type NewAuditEvent } from "./audit-event.repo";
export {
  createAuditSettingsRepo,
  AUDIT_SETTINGS_DEFAULTS,
  type AuditSettings,
  type AuditSettingsView,
} from "./audit-settings.repo";
export { createJobRunRepo, type JobRun, type NewJobRun } from "./job-run.repo";
export { createJobRepo, type Job, type NewJob } from "./job.repo";
export {
  createOrphanedResourceRepo,
  type OrphanedResource,
  type NewOrphanedResource,
} from "./orphaned-resource.repo";
export {
  createHostPortClaimRepo,
  HostPortClaimConflictError,
  HOST_PORT_QUARANTINE_OWNER,
  type HostPortClaim,
  type NewHostPortClaim,
  type HostPortTargetKey,
  type HostPortClaimIdentity,
  type HostPortClaimOwner,
  type PruneHostPortClaimsInput,
} from "./host-port-claim.repo";
export {
  createResourceGrantRepo,
  type ResourceGrant,
  type Permission,
  type ResourceType,
} from "./resource-grant.repo";
export { createOrganizationRepo, type Organization } from "./organization.repo";
export {
  createInvitationPendingGrantRepo,
  type InvitationPendingGrant,
} from "./invitation-pending-grant.repo";
export {
  createNotificationChannelRepo,
  createNotificationSubscriptionRepo,
  createNotificationDefaultRepo,
  createNotificationDeliveryRepo,
  type NotificationChannel,
  type NotificationSubscription,
  type NotificationDefault,
  type NotificationDelivery,
  type ApplicationFailureReminder,
  type ChannelKind,
  type DeliveryStatus,
} from "./notification.repo";
export {
  createStripeTopupGrantRepo,
  type ClaimTopupGrantInput,
  type ClaimTopupGrantResult,
} from "./stripe-topup-grant.repo";
export {
  createBillingAnniversaryGrantRepo,
  type ClaimAnniversaryGrantInput,
  type ClaimAnniversaryGrantResult,
} from "./billing-anniversary-grant.repo";
export {
  createBillingUsageSnapshotRepo,
  type UsageSnapshot,
  type UsageSnapshotInput,
} from "./billing-usage-snapshot.repo";

// ─── Convenience: pre-bound repos using the singleton db ─────────────────────

import type { Database } from "../connection";
import { createUserRepo } from "./user.repo";
import { createSessionRepo } from "./session.repo";
import { createAccountRepo } from "./account.repo";
import { createGitInstallationRepo } from "./git-installation.repo";
import { createGithubInstallStateRepo } from "./github-install-state.repo";
import { createGitSourceRepo } from "./git-source.repo";
import { createProjectGroupRepo } from "./project-group.repo";
import { createProjectRepo } from "./project.repo";
import { createDeploymentRepo } from "./deployment.repo";
import { createDeploymentCheckRepo } from "./deployment-check.repo";
export { createDeploymentCheckRepo, type DeploymentCheck } from "./deployment-check.repo";
import { createDomainRepo } from "./domain.repo";
import { createDomainDnsChallengeRepo } from "./domain-dns-challenge.repo";
import { createDnsCredentialRepo } from "./dns-credential.repo";
import { createCredentialRepo } from "./credential.repo";
import { createRouteProtectionRepo } from "./route-protection.repo";
import { createRouteRuleRepo } from "./route-rule.repo";
import { createWebhookSourceRepo } from "./webhook-source.repo";
import { createIncomingWebhookRepo } from "./incoming-webhook.repo";
import { createSystemNoticeRepo } from "./system-notice.repo";
import { createUpdateStatusRepo } from "./update-status.repo";
import { createSecurityAdvisoryRepo } from "./security-advisory.repo";
import { createServerModuleStatusRepo } from "./server-module-status.repo";
import { createServerContainerStatusRepo } from "./server-container-status.repo";
import { createEdgeTargetVerificationRepo } from "./edge-target-verification.repo";
import { createServiceIncidentRepo } from "./service-incident.repo";
import { createCloudWebhookBindingRepo } from "./cloud-webhook-binding.repo";
import { createCloudDockerWorkspaceRepo } from "./cloud-docker-workspace.repo";
import { createProjectConnectionRepo } from "./project-connection.repo";
import { createCustomAppTemplateRepo } from "./custom-app-template.repo";
import { createWebhookDeliveryRepo } from "./webhook-delivery.repo";
import { createServiceRepo } from "./service.repo";
import { createServiceDeploymentRepo } from "./service-deployment.repo";
import { createSettingsRepo } from "./settings.repo";
import { createInstanceSettingsRepo } from "./instance-settings.repo";
import { createProviderBillingRepo } from "./provider-billing.repo";
import { createComputeDestinationRepo } from "./compute-destination.repo";
export type { ComputeDestination } from "./compute-destination.repo";
import { createServerRepo } from "./server.repo";
import { createComputeClusterRepo } from "./compute-cluster.repo";
import { createClusterRuntimeRepo } from "./cluster-runtime.repo";
import { createClusterDatabaseRepo } from "./cluster-database.repo";
import { createServerClusterRepo } from "./server-cluster.repo";
import { createNetworkPreparationRepo } from "./network-preparation.repo";
import { createServerGithubAuthRepo } from "./server-github-auth.repo";
import { createGithubDeployKeyRepo } from "./github-deploy-key.repo";
import { createServerTunnelRepo } from "./server-tunnel.repo";
import { createManagedMailRepo } from "./managed-mail.repo";
import { createMailServerRepo } from "./mail-server.repo";
import { createMailInboundRepo } from "./mail-inbound.repo";
import { createAnalyticsRepo } from "./analytics.repo";
import { createResourceUsageRepo } from "./resource-usage.repo";
import { createServerUsageRepo } from "./server-usage.repo";
import { createTerminalSessionRepo } from "./terminal-session.repo";
import { createServiceTerminalSessionRepo } from "./service-terminal-session.repo";
import { createCloudHandoffCodeRepo } from "./cloud-handoff-code.repo";
import { createPersonalAccessTokenRepo } from "./personal-access-token.repo";
import { createPersonalAccessTokenGrantRepo } from "./personal-access-token-grant.repo";
import { createOAuthRepo } from "./oauth.repo";
import {
  createBackupDestinationRepo,
  createBackupPolicyRepo,
  createBackupRunRepo,
  createBackupRestoreRepo,
} from "./backup.repo";
import { createDockerMigrationRunRepo } from "./docker-migration.repo";
import { createMemberRepo } from "./member.repo";
import { createInvitationRepo } from "./invitation.repo";
import { createAuditEventRepo } from "./audit-event.repo";
import { createAuditSettingsRepo } from "./audit-settings.repo";
import { createJobRunRepo } from "./job-run.repo";
import { createJobRepo } from "./job.repo";
import { createOrphanedResourceRepo } from "./orphaned-resource.repo";
import { createHostPortClaimRepo } from "./host-port-claim.repo";
import { createResourceGrantRepo } from "./resource-grant.repo";
import { createInvitationPendingGrantRepo } from "./invitation-pending-grant.repo";
import { createOrganizationRepo } from "./organization.repo";
import {
  createNotificationChannelRepo,
  createNotificationSubscriptionRepo,
  createNotificationDefaultRepo,
  createNotificationDeliveryRepo,
} from "./notification.repo";
import { createStripeTopupGrantRepo } from "./stripe-topup-grant.repo";
import { createBillingAnniversaryGrantRepo } from "./billing-anniversary-grant.repo";
import { createBillingUsageSnapshotRepo } from "./billing-usage-snapshot.repo";
import { createBillingPlanGrantRepo } from "./billing-plan-grant.repo";

import type { ConfigurationEncryption } from "../configuration-secrets";
import { createConfigurationSecretsRepo } from "./configuration-secrets.repo";

/** Passive composition: the caller owns both the connection and encryption key. */
export function createRepositories(db: Database, encryption: ConfigurationEncryption) {
  const auditSettingsRepo = createAuditSettingsRepo(db);
  return {
    configurationSecrets: createConfigurationSecretsRepo(db, encryption),
    user: createUserRepo(db),
    session: createSessionRepo(db),
    account: createAccountRepo(db),
    gitInstallation: createGitInstallationRepo(db),
    githubInstallState: createGithubInstallStateRepo(db),
    gitSource: createGitSourceRepo(db),
    projectGroup: createProjectGroupRepo(db),
    project: createProjectRepo(db, encryption),
    deployment: createDeploymentRepo(db, encryption),
    deploymentCheck: createDeploymentCheckRepo(db),
    pullRequestPreview: createPullRequestPreviewRepo(db, encryption),
    domain: createDomainRepo(db),
    domainDnsChallenge: createDomainDnsChallengeRepo(db),
    dnsCredential: createDnsCredentialRepo(db),
    credential: createCredentialRepo(db),
    ingress: createIngressRepo(db),
    routeRule: createRouteRuleRepo(db),
    routeProtection: createRouteProtectionRepo(db, encryption),
    webhookSource: createWebhookSourceRepo(db),
    incomingWebhook: createIncomingWebhookRepo(db),
    notice: createSystemNoticeRepo(db),
    updateStatus: createUpdateStatusRepo(db),
    securityAdvisory: createSecurityAdvisoryRepo(db),
    serverModuleStatus: createServerModuleStatusRepo(db),
    serverContainerStatus: createServerContainerStatusRepo(db),
    edgeTargetVerification: createEdgeTargetVerificationRepo(db),
    serviceIncident: createServiceIncidentRepo(db),
    cloudWebhookBinding: createCloudWebhookBindingRepo(db),
    cloudDockerWorkspace: createCloudDockerWorkspaceRepo(db),
    cloudWorkspace: createCloudWorkspaceRepo(db),
    cloudBuildActivity: createCloudBuildActivityRepo(db),
    projectConnection: createProjectConnectionRepo(db),
    customAppTemplate: createCustomAppTemplateRepo(db),
    webhookDelivery: createWebhookDeliveryRepo(db),
    service: createServiceRepo(db, encryption),
    serviceDeployment: createServiceDeploymentRepo(db),
    settings: createSettingsRepo(db),
    instanceSettings: createInstanceSettingsRepo(db),
    server: createServerRepo(db),
    providerBilling: createProviderBillingRepo(db),
    computeDestination: createComputeDestinationRepo(db),
    serverCluster: createServerClusterRepo(db),
    computeCluster: createComputeClusterRepo(db),
    clusterRuntime: createClusterRuntimeRepo(db),
    clusterStorage: createClusterStorageRepo(db),
    clusterDatabase: createClusterDatabaseRepo(db),
    networkPreparation: createNetworkPreparationRepo(db),
    serverGithubAuth: createServerGithubAuthRepo(db),
    githubDeployKey: createGithubDeployKeyRepo(db),
    serverTunnel: createServerTunnelRepo(db),
    managedMail: createManagedMailRepo(db),
    mailServer: createMailServerRepo(db),
    mailInbound: createMailInboundRepo(db),
    analytics: createAnalyticsRepo(db),
    resourceUsage: createResourceUsageRepo(db),
    serverUsage: createServerUsageRepo(db),
    terminalSession: createTerminalSessionRepo(db),
    serviceTerminalSession: createServiceTerminalSessionRepo(db),
    cloudHandoffCode: createCloudHandoffCodeRepo(db),
    personalAccessToken: createPersonalAccessTokenRepo(db),
    assistant: createAssistantRepo(db),
    assistantAgents: createAssistantAgentsRepo(db),
    assistantAutomations: createAssistantAutomationsRepo(db),
    chatApps: createChatAppsRepo(db),
    patGrant: createPersonalAccessTokenGrantRepo(db),
    oauth: createOAuthRepo(db, encryption),
    backupDestination: createBackupDestinationRepo(db),
    backupPolicy: createBackupPolicyRepo(db),
    backupRun: createBackupRunRepo(db),
    backupRestore: createBackupRestoreRepo(db),
    dockerMigrationRun: createDockerMigrationRunRepo(db),
    member: createMemberRepo(db),
    invitation: createInvitationRepo(db),
    auditSettings: auditSettingsRepo,
    auditEvent: createAuditEventRepo(db, auditSettingsRepo),
    jobRun: createJobRunRepo(db),
    job: createJobRepo(db),
    actions: createActionsRepo(db),
    actionOidc: createActionOidcRepo(db),
    actionStorage: createActionStorageRepo(db),
    actionBilling: createActionBillingRepo(db),
    managementBilling: createManagementBillingRepo(db),
    orphanedResource: createOrphanedResourceRepo(db),
    hostPortClaim: createHostPortClaimRepo(db),
    resourceGrant: createResourceGrantRepo(db),
    invitationPendingGrant: createInvitationPendingGrantRepo(db),
    organization: createOrganizationRepo(db),
    notificationChannel: createNotificationChannelRepo(db),
    notificationSubscription: createNotificationSubscriptionRepo(db),
    notificationDefault: createNotificationDefaultRepo(db),
    notificationDelivery: createNotificationDeliveryRepo(db),
    stripeTopupGrant: createStripeTopupGrantRepo(db),
    billingAnniversaryGrant: createBillingAnniversaryGrantRepo(db),
    billingUsageSnapshot: createBillingUsageSnapshotRepo(db),
    billingPlanGrant: createBillingPlanGrantRepo(db),
    cloudSupport: createCloudSupportRepo(db),
    cloudCustomerEmail: createCloudCustomerEmailRepo(db),
    rateLimit: createRateLimitRepo(db),
  } as const;
}

export type Repositories = ReturnType<typeof createRepositories>;

export { createComputeClusterRepo, type ComputeClusterRecord } from "./compute-cluster.repo";
