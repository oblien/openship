import { createRemoteGitOperations } from "./git-client";
import type { GitOperations } from "@repo/contracts";
import { createRemoteActionOperations } from "./action-client";
import type { ActionOperations } from "@repo/contracts";
import { isCreateDeploymentResult, isAcceptedDeploymentResult, parseCreateDeploymentInput, parseInput, isRecord, PrepareDeployBody, BuildAccessBody, ResourceIdSchema, type PreparedProject, type DeploymentOperations } from "@repo/contracts";
import { ApiError } from "./errors";
import { HttpClient, type HttpClientOptions } from "./http";
import { snapshotSourceInput, type DeploySourceInput, type SourceDeploymentResult } from "./source-input";
import { createRemoteDeploymentResources } from "./deployment-client";
import { createDeploymentHandle, type DeploymentHandle } from "./deployment-handle";
import { createRemoteProjectOperations } from "./project-client";
import { createRemoteSourceOperations } from "./source-client";
import { createRemoteServiceOperations } from "./service-client";
import { createRemoteDomainOperations } from "./domain-client";
import { createRemoteProviderOperations } from "./provider-client";
import { createRemoteDnsOperations } from "./dns-client";
import { createRemoteCredentialOperations } from "./credential-client";
import { createRemoteServerOperations } from "./server-client";
import { createRemoteSystemOperations } from "./system-client";
import { createRemoteAppOperations } from "./app-client";
import { createRemoteBackupDestinationOperations } from "./backup-destination-client";
import { createRemoteBackupOperations } from "./backup-client";
import { createRemoteJobOperations } from "./job-client";
import type { JobOperations } from "@repo/contracts";
import { createRemoteAnalyticsOperations } from "./analytics-client";
import type { AnalyticsOperations } from "@repo/contracts";
import { createRemoteIssueOperations } from "./issues-client";
import type { IssueOperations } from "@repo/contracts";
import { createRemoteNotificationOperations } from "./notifications-client";
import type { NotificationOperations } from "@repo/contracts";
import { createRemoteUserSettingsOperations } from "./settings-client";
import type { UserSettingsOperations } from "@repo/contracts";
import { createRemoteAuditOperations } from "./audit-client";
import type { AuditOperations } from "@repo/contracts";
import { createRemoteUpdateOperations } from "./updates-client";
import type { UpdateOperations } from "@repo/contracts";
import { createRemoteWebhookOperations } from "./webhooks-client";
import type { WebhookOperations } from "@repo/contracts";
import { createRemoteTokenOperations } from "./tokens-client";
import type { TokenOperations } from "@repo/contracts";
import { createRemotePermissionOperations } from "./permissions-client";
import type { PermissionOperations } from "@repo/contracts";
import { createRemoteGitHubOperations } from "./github-client";
import type { GitHubOperations } from "@repo/contracts";
import { createRemoteNoticeOperations } from "./notices-client";
import type { NoticeOperations } from "@repo/contracts";
import { createRemoteBillingOperations } from "./billing-client";
import type { BillingOperations } from "@repo/contracts";
import type { ReferralOperations } from "@repo/contracts";
import { createRemoteReferralOperations } from "./referrals-client";
import type { BackupOperations } from "@repo/contracts";
import type { BackupDestinationOperations } from "@repo/contracts";
import { deploySourceWorkflow } from "./source-workflow";
import { createRemoteTerminalOperations, type TerminalOperations } from "./terminal-client";
import { createRemoteMailOperations, type RemoteMailOperations } from "./mail-client";
import { createRemoteMigrationOperations } from "./migration-client";
import type { MigrationOperations } from "@repo/contracts";
import { createRemoteInstanceOperations } from "./instance-client";
import type { InstanceOperations } from "@repo/contracts";
import type { ProjectOperations, SourceOperations, ServiceOperations, DomainOperations, DnsOperations, ProviderOperations, CredentialOperations, ServerOperations, SystemOperations, AppOperations } from "@repo/contracts";

export { ApiError } from "./errors";
export { OpenshipOperatorClient, type OpenshipOperatorClientOptions } from "./operator-client";
export { OperationError, ValidationError, parseOptionalEnvironmentScope } from "@repo/contracts";
export { normalizeComposeServices } from "./compose";
export { HttpClient, type HttpClientOptions, type HttpRequestOptions, type PaginateOptions } from "./http";
export { parseSSE, type SSEEvent } from "./events";
export { iteratePages, type Page, type PageRequest, type PageIteratorOptions } from "./pagination";
export { createDeploymentHandle, waitForDeployment, consumeDeploymentEvents, type DeploymentHandle, type DeploymentOutcome, type WaitForDeploymentOptions, type DecodedDeploymentEvent, type DeploymentStreamResult } from "./deployment-handle";
export type { DeploySourceInput, SourceDeploymentResult } from "./source-input";
export type { TerminalOperations, TerminalOptions, TerminalSession, TerminalSocket } from "./terminal-client";
export type * from "@repo/contracts";

export interface OpenshipClientOptions extends Omit<HttpClientOptions, "internalToken"> {}

/** Remote facade. The client entry has no native platform or database dependency. */
export class OpenshipClient {
  /** Interactive terminals use authenticated HTTP tickets and WebSockets. */
  readonly terminal: TerminalOperations;
  /** Cloud email sending and mail server administration. */
  readonly mail: RemoteMailOperations;
  readonly migrations: MigrationOperations;
  readonly instance: InstanceOperations;
  readonly deployments: DeploymentOperations;
  readonly projects: ProjectOperations;
  readonly sources: SourceOperations;
  readonly services: ServiceOperations;
  readonly domains: DomainOperations;
  readonly dns: DnsOperations;
  readonly credentials: CredentialOperations;
  readonly servers: ServerOperations;
  readonly providers: ProviderOperations;
  readonly system: SystemOperations;
  readonly apps: AppOperations;
  readonly backupDestinations: BackupDestinationOperations;
  readonly backups: BackupOperations;
  readonly billing: BillingOperations;
  readonly referralProgram: ReferralOperations;
  /** @deprecated Use referralProgram. */
  readonly affiliates: ReferralOperations;
  readonly notices: NoticeOperations;
  readonly git: GitOperations;
  readonly github: GitHubOperations;
  readonly permissions: PermissionOperations;
  readonly tokens: TokenOperations;
  readonly webhooks: WebhookOperations;
  readonly updates: UpdateOperations;
  readonly audit: AuditOperations;
  readonly settings: UserSettingsOperations;
  readonly notifications: NotificationOperations;
  readonly issues: IssueOperations;
  readonly analytics: AnalyticsOperations;
  readonly jobs: JobOperations;
  readonly actions: ActionOperations;
  readonly http: HttpClient;
  private readonly options: Readonly<OpenshipClientOptions>;

  constructor(options: OpenshipClientOptions) {
    this.options = Object.freeze({ ...options });
    const http = this.http = new HttpClient(options);
    this.terminal = createRemoteTerminalOperations(http);
    this.mail = createRemoteMailOperations(http);
    this.migrations = createRemoteMigrationOperations(http);
    this.instance = createRemoteInstanceOperations(http);
    this.projects = createRemoteProjectOperations(http, options.fetch);
    this.sources = createRemoteSourceOperations(http);
    this.services = createRemoteServiceOperations(http);
    this.domains = createRemoteDomainOperations(http);
    this.dns = createRemoteDnsOperations(http);
    this.credentials = createRemoteCredentialOperations(http);
    this.servers = createRemoteServerOperations(http);
    this.providers = createRemoteProviderOperations(http);
    this.system = createRemoteSystemOperations(http);
    this.apps = createRemoteAppOperations(http);
    this.backupDestinations = createRemoteBackupDestinationOperations(http);
    this.backups = createRemoteBackupOperations(http);
    this.billing = createRemoteBillingOperations(http);
    this.referralProgram = createRemoteReferralOperations(http);
    this.affiliates = this.referralProgram;
    this.notices = createRemoteNoticeOperations(http);
    this.git = createRemoteGitOperations(http);
    this.github = createRemoteGitHubOperations(http);
    this.permissions = createRemotePermissionOperations(http);
    this.tokens = createRemoteTokenOperations(http);
    this.webhooks = createRemoteWebhookOperations(http);
    this.updates = createRemoteUpdateOperations(http);
    this.audit = createRemoteAuditOperations(http);
    this.settings = createRemoteUserSettingsOperations(http);
    this.notifications = createRemoteNotificationOperations(http);
    this.issues = createRemoteIssueOperations(http);
    this.analytics = createRemoteAnalyticsOperations(http);
    this.jobs = createRemoteJobOperations(http);
    this.actions = createRemoteActionOperations(http);
    this.deployments = Object.freeze({
      ...createRemoteDeploymentResources(http),
      async prepare(value) {
        const response = await http.request("/deployments/prepare", { method: "POST", body: JSON.stringify(parseInput(PrepareDeployBody, value)) });
        if (!isRecord(response) || typeof response.stack !== "string" || !isRecord(response.repository)) throw new ApiError("Invalid preparation response", 502, response);
        return response as PreparedProject;
      },
      async buildAccess(value) {
        const response = await http.request("/deployments/build/access", { method: "POST", body: JSON.stringify(parseInput(BuildAccessBody, value)) });
        if (!isAcceptedDeploymentResult(response)) throw new ApiError("Invalid build response", 502, response);
        return response;
      },
      async start(value) {
        const id = parseInput(ResourceIdSchema, value);
        // The HTTP start route streams after dispatch; the first event contains
        // the durable ids and closing the transport does not cancel the build.
        for await (const event of http.events(`/deployments/${encodeURIComponent(id)}/build`, { method: "POST" })) {
          if (event.event !== "started") continue;
          let response: unknown;
          try { response = JSON.parse(event.data); } catch { throw new ApiError("Invalid build response", 502, null); }
          if (!isAcceptedDeploymentResult(response)) throw new ApiError("Invalid build response", 502, response);
          return response;
        }
        throw new ApiError("Build start did not return a deployment", 502, null);
      },
      async create(value) {
        const input = parseCreateDeploymentInput(value);
        const body = await http.request<{ data?: unknown }>("/deployments", {
          method: "POST",
          body: JSON.stringify(input),
        });
        if (!isCreateDeploymentResult(body?.data))
          throw new ApiError("Invalid deployment response", 502, body);
        return body.data;
      },
    } satisfies DeploymentOperations);
  }

  /** A new fixed tenant view; other views retain their credentials and organization. */
  scope(organizationId: string): OpenshipClient {
    return new OpenshipClient({ ...this.options, organizationId });
  }

  deployment(id: string): DeploymentHandle {
    return createDeploymentHandle(this.deployments, id);
  }

  async deploy(input: DeploySourceInput): Promise<SourceDeploymentResult> {
    const command = snapshotSourceInput(input);
    return deploySourceWorkflow(this, command);
  }
}
