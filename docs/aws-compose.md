# Deploy Docker Compose on AWS

Choose **Amazon Web Services** when importing a Compose project. Select the connected account and region, review each service, then confirm the resources and estimated charges in **Review**. Creating or changing this placement requires server administration rights in the workspace and an active AWS connection with administrator access. Use a dedicated AWS account for workloads you trust. A new environment provisions its own infrastructure.

## Choose a target for each service

| Workload | Destination | What to check |
| --- | --- | --- |
| Web app or API | ECS Fargate service | Choose the HTTP port, path, health endpoint and replica count. The app must listen on the container network interface. |
| Worker | Private ECS Fargate service | Leave the public path unset. The process must keep running. |
| Migration | One-time ECS task | Runs before service updates. Exit code zero allows rollout. Make migrations repeatable and compatible with the running version. |
| Scheduled work | EventBridge Scheduler and Fargate | Supply a UTC rate or cron expression. Each run starts a new task. |
| PostgreSQL or MySQL | RDS or Aurora Serverless v2 | New databases start empty. Confirm the engine, database name and application compatibility. |
| Redis or Valkey | ElastiCache for Valkey | The default is a single node with TLS and backups. There is no standby for automatic failover. |
| Existing data service | Supplied hostname | The address must be reachable from the project VPC. Provide your credentials in environment settings. |
| Named app volume | Amazon EFS | Enable EFS for each consuming service. The same volume name selects the same access point within this project. |

OpenShip does not transfer local volumes or database contents. Import your data separately or point to an existing endpoint. A release cannot rename or remove a managed database, cache or EFS volume, shrink RDS storage, or replace a database by changing its identity. Bind mounts, generated local files, GPU requests and shared host namespaces require another configuration or a Docker server.

## Build and runtime

A Dockerfile build requires a supported Git source. CodeBuild checks out the authorized commit in AWS and builds Linux x86-64 images. Each build context and Dockerfile must resolve within the repository and its context respectively. Docker build arguments are passed only to the services that declare them. Keep credentials out of build arguments, command lines and health checks. Docker builds can expose them through image history or logs.

OpenShip publishes built images to the project's private ECR repository and uses their digests in task definitions. A stack of prebuilt images skips CodeBuild. Use accessible images with immutable digests for repeatability. A tag can change between deployments.

Runtime configuration uses a versioned Secrets Manager secret per task family. Each task execution role can fetch its own settings. Enter database references with the Compose service name, such as `DATABASE_URL=postgresql://db/app`, `WORDPRESS_DB_HOST=mysql:3306` or `REDIS_URL=redis://cache:6379`. The adapter rewrites recognized references using the provider endpoint and generated credentials. Check your client's TLS settings, especially when it uses separate host and port variables. Services in one project share a network trust boundary.

## Routing and operations

A private project has no public URL. For public access, choose one service at `/` and distinct path prefixes such as `/api` for other HTTP services. Apps receive the original request path. CloudFront terminates viewer HTTPS and forwards requests to a private application load balancer through a [VPC origin](https://docs.aws.amazon.com/AmazonCloudFront/latest/DeveloperGuide/private-content-vpc-origins.html). The origin uses HTTP inside the VPC. Configure additional hostnames through the shared domain and DNS flow. Shared hostnames use the same path rules. Dedicated hostname rules take priority when both the hostname and path match.

The project VPC spans two availability zones. Fargate tasks have public IPv4 addresses for outbound access, with inbound traffic restricted by security groups. Managed databases, cache and EFS mount targets use private subnets. The deployment stream shows CloudFormation events and links. On first deploy, RDS, ElastiCache and CloudFront can each take several minutes to provision. An unchanged public origin reuses its existing distribution.

**Topology** shows deployed services, routing and storage. **Monitoring & Logs** uses CloudWatch task logs and ECS service CPU and memory metrics. Check the last task exit reason and service events if a rollout fails. The ECS deployment circuit breaker can roll a service back. Completed SQL changes and writes to shared volumes survive a failed rollout.

Open a saved draft with **Review & deploy**. The AWS account and region stay fixed. In **Routing**, turn on **Public HTTPS** for a web service and check its container port. The first public service receives the root path. Additional services can use their own paths or domains. Review the costs and approve resource creation before deploying.

To publish an existing private app, open **Domains & Routes → Set up routing** and enable **Public HTTPS**. Enter the port the app listens on inside the container. For a mapping of `127.0.0.1:3090:3000`, use `3000`. Keep one shared route at `/`. Use **Edit routing** to change ports, paths, health checks or service domains. Choose **Destination** to move a route. Selecting an app with a public route swaps the two routes. Each app keeps its own port and health check. Choose **Save routes** to apply the changes to the active version. The first public route requires confirmation of estimated AWS charges.

OpenShip updates the deployed CloudFormation templates and tracks progress in **Domains & Routes**. You can leave the page and return while AWS works. A path change updates listener rules. Attaching or detaching a load balancer or changing the target port can [restart the affected ECS tasks](https://docs.aws.amazon.com/AmazonECS/latest/APIReference/API_UpdateService.html). OpenShip keeps the current deployment version and skips image builds and migration jobs. Unrelated saved configuration stays pending. Once the public address is ready, connect a custom domain on the same page.

Turning off the last public route removes the distribution and load balancer after the tasks switch to private access. OpenShip releases the DNS records it tracks for that distribution. Remove any DNS records you created manually. When other routes stay public, a domain left on the distribution can fall back to the root service. Remove unused aliases in **Domains & Routes**.

In **Apps & Services**, open a service to inspect its live AWS resource. Tasks also have environment and log tabs. Use **Edit configuration** to change task CPU and memory, replica counts and schedules. Changes to task capacity require a fresh cost review. Service types and storage placement stay fixed after the first deployment attempt, including a failed attempt that may have provisioned resources.

In **Settings → Environment Variables**, choose shared variables or a task's overrides. Saved changes take effect on the next deployment. Database and cache credentials are managed separately.

**Pause** scales services to zero and disables future schedules. In-flight standalone tasks can finish. Storage, load balancers, data services and other provisioned resources can continue to incur charges. **Resume** restores the declared service counts and schedules.

**Delete** removes project-owned compute, schedules, routing, image repositories and networking. By default, OpenShip retains EFS and requests final snapshots for managed databases and caches. Save the AWS resource identifiers and recovery information before deleting. Retained resources are managed in your AWS account and can incur charges. Explicit data removal skips final snapshots and removes the live EFS filesystem. Existing backups and external endpoints are outside this operation.

## Estimate and verify

Review shows a monthly range for task capacity, IPv4, data services, routing, build minutes, storage and metered usage. The estimate uses US East (N. Virginia) reference rates and the regional CodeBuild rate when available. Adjust requests, transfer, builds and minutes to match the application. Verify regional rates and quotas in AWS before committing to a budget.

Run the local examples with `bash packages/adapters/scripts/verify-aws-compose.sh <local-docker-context>`. The script creates disposable projects for nginx with a worker, Node with PostgreSQL and Redis, and WordPress with MySQL. It checks HTTP and service communication and removes the test containers and volumes. The fixtures exercise the source applications locally. A live AWS deployment incurs separate charges.

### Live sandbox checks

The optional live checks use the AWS SDK credential chain for the caller. Set `AWS_REGION`, `OPENSHIP_TEST_ROLE_ARN` and `OPENSHIP_TEST_EXTERNAL_ID` for a dedicated sandbox role with the same external ID trust policy and administrator access as a connected account. Run from the repository root. Both commands create billable resources.

```sh
node --import tsx packages/adapters/scripts/verify-aws-compose-live.ts public --create-billable-resources
node --import tsx packages/adapters/scripts/verify-aws-compose-live.ts data --create-billable-resources
```

The public scenario checks two releases at one HTTPS address and inspects the scheduler and routing topology. The data scenario builds a pinned Docker example on AWS, runs SQL and TLS cache checks, reads an EFS file from a different task and exercises pause and resume. Each invocation generates a new project ID and removes its own stacks with explicit test data deletion. Keep the printed stack prefix until cleanup succeeds. If interrupted, check that prefix in CloudFormation for remaining resources.
