On your laptop, it's one command.

docker compose up

On AWS, it's ECS, ECR, Fargate, RDS, ElastiCache, EFS, CloudFront, CodeBuild, IAM, VPCs, load balancers, and certificates.

Why the hell can't it be one click there too?

Introducing OpenShip 2.0.

We started by giving developers a platform to deploy and manage applications on their own servers.

Today, we're giving them their own cloud platform.

Imagine the deployment experience of Vercel and Railway, running directly on your own AWS, Cloudflare, Google Cloud, and Azure accounts.

Free. Open source.

Here's what we've built.

— Bring your own cloud

• Amazon Web Services
• Cloudflare
• Google Cloud
• Microsoft Azure
• DigitalOcean
• Your existing servers and homelab

Connect your account once. Deploy from Git.

— Turn Docker Compose into managed AWS infrastructure

That docker-compose.yml you wrote for localhost?

It's now an AWS deployment plan.

• Applications → ECS Fargate
• Background workers → ECS Fargate
• PostgreSQL & MySQL → Amazon RDS
• Redis → Amazon ElastiCache
• Persistent volumes → Amazon EFS
• Container builds → AWS CodeBuild
• Container registry → Amazon ECR
• Global delivery → CloudFront
• Automatic HTTPS → AWS Certificate Manager
• Scheduled jobs and database migrations
• Private networking and load balancing

OpenShip figures out how everything connects, generates your infrastructure topology, and estimates your monthly bill before you deploy.

You can even compare the cost of managed infrastructure against running the same stack on a single VM.

Then click Deploy.

Open your AWS console.

Everything is there. In your account.

— Serverless & Edge

• Deploy Next.js applications to Cloudflare Workers
• Deploy Node.js applications to AWS Lambda
• Deploy static sites to Cloudflare or S3 + CloudFront
• Git-based deployments
• Automatic builds
• Custom domains and HTTPS
• Live deployment logs
• Rollbacks

— Infrastructure in one click

• Create cloud servers
• Provision databases and caches
• Configure DNS
• Set up automated backups to S3 or Cloudflare R2
• Monitor applications and infrastructure
• Track cloud usage and billing
• Manage secrets and environment variables

All from the same dashboard.

— Scale beyond a single server

• Kubernetes clusters
• Docker Swarm
• Horizontal scaling
• Load balancing
• Multi-server deployments

And everything from the original OpenShip is still here.

Built-in mail server, unlimited mailboxes, webmail, databases, monitoring, backups, security rules, team management, isolated environments, Desktop, CLI, REST API, and MCP for AI agents.

— Now the interesting part. Pricing.

A lightweight API serving 10 million requests per month at 3ms of CPU time per request fits within Cloudflare Workers' $5 monthly plan.

That's a quarter of Vercel Pro's starting price.

And how much does OpenShip charge you for managing it when you self-host?

$0.

No platform fees.
No infrastructure markup.
No per-seat fees.
No revenue share.

You pay your infrastructure provider directly.

We wanted to give every developer the experience of a fully managed application platform while keeping complete ownership of their infrastructure.

So we built it.

And gave it away for free.

OpenShip 2.0.

Your code.
Your infrastructure.
Your cloud.
