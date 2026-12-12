import { existsSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { AWS_ADMINISTRATOR_POLICY_ARN } from "@repo/core";
import { expect, it } from "vitest";
import {
  awsRoleCommand,
  awsManualPolicy,
  azureConnectionCommand,
  googleConnectionCommand,
  parseGoogleConnection,
  parseAwsConnection,
  parseAzureConnection,
} from "./cloud-shell";
import template from "./aws/aws-role.json";

const externalId = "openship-" + "a".repeat(64);
const principalArn = "arn:aws:iam::111122223333:role/deploy/OpenShip";

const roleArn = "arn:aws:iam::111122223333:role/OpenShipAccess-DeploymentRole";
const accessKeyId = "AKIA" + "A".repeat(16);
const secretAccessKey = "x".repeat(40);
const credentials = { roleArn, accessKeyId, secretAccessKey };

it("renders valid Bash and rejects invalid workspace identifiers", () => {
  for (const script of [
    awsRoleCommand({ externalId, principalArn }),
    awsRoleCommand({ externalId }),
    ...["on", "off"].flatMap(administratorAccess => [azureConnectionCommand({ administratorAccess }), googleConnectionCommand({ administratorAccess })]),
  ]) {
    const check = spawnSync("bash", ["-n"], { input: script });
    expect(check.stderr.toString()).toBe("");
    expect(check.status).toBe(0);
  }
  for (const script of [
    awsRoleCommand({ externalId, principalArn }),
    awsRoleCommand({ externalId }),
    awsRoleCommand({ externalId }, {}, roleArn),
  ])
    expect(script).not.toMatch(/\/dev\/tty|\[y\/N\]|\bread -r/);
  expect(awsRoleCommand({ externalId: "something else", principalArn })).toBeUndefined();
  expect(awsRoleCommand({ externalId, principalArn: "*" })).toBeUndefined();
});

function runSetup(
  principal: string | undefined,
  {
    count = "0",
    user = "workspace-user",
    stack,
    fields = {},
  }: {
    count?: string;
    user?: string;
    stack?: {
      workspace: string;
      administrator: boolean;
      manageDns?: boolean;
      readBilling?: boolean;
    };
    fields?: Record<string, string>;
  } = {},
) {
  const script = `exec 3>&2
  aws() {
    printf '%s\\n' "$1 $2" >&3
    case "$1 $2" in
      "cloudformation deploy") printf '%s\\n' "$@" >&2 ;;
      "cloudformation describe-stacks")
        if [[ "$*" != *"--output json"* ]]; then echo "$ROLE"
        elif [[ -n "$STACK" ]]; then echo "$STACK"
        else echo "(ValidationError) Stack does not exist" >&2; return 1; fi ;;
      "cloudformation describe-stack-resource") echo "$WORKSPACE_USER" ;;
      "iam list-access-keys") [[ "$3" == --user-name && "$4" == "$WORKSPACE_USER" ]] && echo "$COUNT" ;;
      "iam create-access-key") [[ "$3" == --user-name && "$4" == "$WORKSPACE_USER" ]] && echo "$KEY" ;;
      *) return 1 ;;
    esac
  }`;
  return spawnSync("bash", [], {
    input: script + "\n" + awsRoleCommand({ externalId, principalArn: principal }, fields),
    encoding: "utf8",
    env: {
      PATH: process.env.PATH,
      NODE_ENV: "test",
      ROLE: roleArn,
      WORKSPACE_USER: user,
      STACK: stack
        ? JSON.stringify({
            Stacks: [
              {
                Parameters: [
                  { ParameterKey: "WorkspaceId", ParameterValue: stack.workspace },
                  { ParameterKey: "WorkspaceCredentials", ParameterValue: String(!principal) },
                  {
                    ParameterKey: "AdministratorAccess",
                    ParameterValue: String(stack.administrator),
                  },
                  ...Object.entries({ ManageDns: stack.manageDns, ReadBilling: stack.readBilling })
                    .filter(([, value]) => value !== undefined)
                    .map(([ParameterKey, value]) => ({
                      ParameterKey,
                      ParameterValue: String(value),
                    })),
                ],
              },
            ],
          })
        : "",
      COUNT: count,
      KEY: JSON.stringify({
        AccessKey: { AccessKeyId: accessKeyId, SecretAccessKey: secretAccessKey },
      }),
    },
  });
}

it("issues a workspace key and prints one importable JSON line after a successful stack update", () => {
  const result = runSetup(undefined);
  expect(result.status, result.stderr).toBe(0);
  expect(result.stderr).toContain("WorkspaceCredentials=true");
  expect(result.stderr).not.toContain("TrustedPrincipal=");
  expect(result.stderr).not.toContain(secretAccessKey);
  const lines = result.stdout.trim().split("\n");
  expect(lines.at(-4)).toContain("OpenShip · AWS credentials ready");
  expect(lines.at(-3)).toContain("Credentials in OpenShip");
  expect(lines.at(-2)).toBe("");
  expect(result.stdout).not.toContain("\x1b");
  expect(parseAwsConnection(lines.at(-1)!)).toEqual(credentials);
});

it("prints only the deployment ARN when OpenShip has a controller identity", () => {
  const result = runSetup(principalArn);
  expect(result.status, result.stderr).toBe(0);
  expect(result.stderr).toContain("TrustedPrincipal=" + principalArn);
  expect(result.stderr).not.toContain("iam create-access-key");
  expect(result.stdout.trim().split("\n").at(-1)).toBe(roleArn);
});

it("applies the selected permissions on reuse and stops at a foreign workspace", () => {
  const run = (workspace: string, administrator: boolean) =>
    runSetup(principalArn, { stack: { workspace, administrator } });
  expect(run(externalId, false).stderr).toContain("cloudformation deploy");
  const updated = run(externalId, true);
  expect(updated.status).toBe(0);
  expect(updated.stdout).toContain("AdministratorAccess → false");
  expect(updated.stderr).toContain("cloudformation deploy");
  const foreign = run("another-workspace", false);
  expect(foreign.status).toBe(1);
  expect(foreign.stderr).not.toContain("cloudformation deploy");
});

it("explicitly removes unchecked service grants when setup reuses a scoped role", () => {
  const stack = { workspace: externalId, administrator: false, manageDns: true, readBilling: true };
  for (const disabled of ["manageDns", "readBilling"] as const) {
    const fields = {
      administratorAccess: "off",
      manageDns: "on",
      readBilling: "on",
      [disabled]: "off",
    };
    const dns = "ManageDns=" + (fields.manageDns === "on");
    const billing = "ReadBilling=" + (fields.readBilling === "on");
    const applied = runSetup(principalArn, { stack, fields });
    expect(applied.status, applied.stderr).toBe(0);
    expect(applied.stderr.split("\n")).toEqual(
      expect.arrayContaining([dns, billing, "AdministratorAccess=false"]),
    );
  }
});

it("adds one key alongside an existing key and stops before deployment when both slots are occupied", () => {
  const stack = { workspace: externalId, administrator: false };
  const fields = { administratorAccess: "on" };
  const result = runSetup(undefined, { count: "1", stack, fields });
  expect(result.status, result.stderr).toBe(0);
  expect(result.stderr.match(/iam create-access-key/g)).toHaveLength(1);
  expect(result.stdout.split(secretAccessKey)).toHaveLength(2);
  expect(parseAwsConnection(result.stdout.trim().split("\n").at(-1)!)).toEqual(credentials);
  const full = runSetup(undefined, { count: "2", stack, fields });
  expect(full.status).not.toBe(0);
  expect(full.stderr).toContain("Both key slots");
  expect(full.stderr).not.toMatch(/cloudformation deploy|iam create-access-key/);
});

it("stops before issuing a key when both slots are used or the stack user is absent", () => {
  for (const result of [
    runSetup(undefined, { count: "2" }),
    runSetup(undefined, { user: "None" }),
  ]) {
    expect(result.status).toBe(1);
    expect(result.stderr).not.toContain("iam create-access-key");
    expect(result.stdout).not.toContain(secretAccessKey);
  }
});

it("restricts the workspace key to assuming its own role with its organization’s external ID", () => {
  const trust = template.Resources.DeploymentRole.Properties.AssumeRolePolicyDocument.Statement[0];
  expect(trust.Condition).toEqual({ StringEquals: { "sts:ExternalId": { Ref: "WorkspaceId" } } });
  expect(trust.Principal.AWS).toContainEqual({
    "Fn::If": [
      "UseWorkspaceCredentials",
      { "Fn::GetAtt": ["ConnectionUser", "Arn"] },
      { Ref: "AWS::NoValue" },
    ],
  });
  expect(template.Resources.ConnectionUserRestrictions.Properties.PolicyDocument.Statement).toEqual(
    [
      { Effect: "Deny", NotAction: "sts:AssumeRole", Resource: "*" },
      {
        Effect: "Deny",
        Action: "sts:AssumeRole",
        NotResource: { "Fn::GetAtt": ["DeploymentRole", "Arn"] },
      },
    ],
  );
  expect(Object.keys(template.Outputs)).toEqual(["RoleArn"]);
});

it("imports only complete workspace keys and discards unrelated clipboard fields", () => {
  expect(parseAwsConnection(JSON.stringify({ ...credentials, dns: "true" }))).toEqual(credentials);
  for (const invalid of [
    roleArn,
    "null",
    "{}",
    JSON.stringify({ ...credentials, roleArn: "*" }),
    JSON.stringify({ ...credentials, secretAccessKey: "short" }),
    "x".repeat(16385),
  ]) {
    expect(parseAwsConnection(invalid)).toBeUndefined();
  }
});

it("allows direct instance discovery while keeping EC2 mutations behind CloudFormation", () => {
  const statements =
    template.Resources.DeploymentRole.Properties.Policies[0].PolicyDocument.Statement;
  const direct = statements
    .filter((rule) => !rule.Condition && rule.Effect === "Allow")
    .flatMap((rule) => [rule.Action].flat())
    .filter((action) => action.startsWith("ec2:"));
  expect(direct).toEqual([
    "ec2:DescribeInstances",
    "ec2:DescribeInstanceTypes",
    "ec2:DescribeInstanceTypeOfferings",
  ]);
  expect(
    statements.find(
      (rule) => Array.isArray(rule.Action) && rule.Action.includes("ec2:RunInstances"),
    )?.Condition,
  ).toEqual({ "ForAnyValue:StringEquals": { "aws:CalledVia": "cloudformation.amazonaws.com" } });
});

it("imports only machine credentials from the selected resource group", () => {
  const fields = {
    tenantId: crypto.randomUUID(),
    subscriptionId: crypto.randomUUID(),
    resourceGroup: "my-group",
    clientId: crypto.randomUUID(),
    clientSecret: "fixture-only",
  };
  expect(parseAzureConnection(JSON.stringify({ ...fields, authorization: "oauth" }))).toEqual(
    fields,
  );
  for (const value of [
    "",
    "null",
    "{}",
    JSON.stringify({ ...fields, subscriptionId: "*" }),
    JSON.stringify({ ...fields, clientSecret: "" }),
  ]) {
    expect(parseAzureConnection(value)).toBeUndefined();
  }
});

it("updates only the original workspace stack, preserving its trust and keys", () => {
  const trust = { externalId };
  expect(awsRoleCommand(trust, {}, "invalid")).toBeUndefined();
  const script = awsRoleCommand(trust, { manageDns: "on" }, roleArn)!;
  const run = (savedRole: string, workspace: string, update = "ok") => {
    const current = {
      Stacks: [
        {
          StackId: "saved-stack-id",
          Outputs: [{ OutputKey: "RoleArn", OutputValue: savedRole }],
          Parameters: [
            { ParameterKey: "WorkspaceId", ParameterValue: workspace },
            { ParameterKey: "TrustedPrincipal", ParameterValue: principalArn },
            { ParameterKey: "WorkspaceCredentials", ParameterValue: "false" },
            { ParameterKey: "ReadBilling", ParameterValue: "true" },
          ],
        },
      ],
    };
    return spawnSync("bash", [], {
      encoding: "utf8",
      env: {
        PATH: process.env.PATH,
        NODE_ENV: "test",
        CURRENT: JSON.stringify(current),
        UPDATE: update,
      },
      input:
        `exec 3>&2
      aws() {
        case "$1 $2" in
          "cloudformation describe-stacks") echo "$CURRENT" ;;
          "cloudformation update-stack") echo "$@" >&3; [[ "$UPDATE" == ok ]] || { echo "$UPDATE"; return 1; } ;;
          "cloudformation wait") echo "$@" >&2 ;;
          *) echo "unexpected $*" >&2; return 1 ;;
        esac
      }\n` + script,
    });
  };
  const applied = run(roleArn, externalId);
  expect(applied.status, applied.stderr).toBe(0);
  expect(applied.stderr).toContain("--stack-name saved-stack-id");
  expect(applied.stderr).toContain("wait stack-update-complete");
  expect(applied.stderr).not.toContain("create-access-key");
  const parameters = JSON.parse(applied.stderr.split("--parameters ")[1].split("\n")[0]);
  expect(parameters).toEqual([
    ...["WorkspaceId", "TrustedPrincipal", "WorkspaceCredentials"].map((ParameterKey) => ({
      ParameterKey,
      UsePreviousValue: true,
    })),
    { ParameterKey: "ManageDns", ParameterValue: "true" },
    { ParameterKey: "ReadBilling", ParameterValue: "false" },
    { ParameterKey: "AdministratorAccess", ParameterValue: "false" },
  ]);
  for (const refused of [run(principalArn, externalId), run(roleArn, "other")]) {
    expect(refused.status).not.toBe(0);
    expect(refused.stderr).not.toContain("update-stack");
  }
  expect(run(roleArn, externalId, "No updates are to be performed.").status).toBe(0);
  expect(run(roleArn, externalId, "AccessDenied").status).not.toBe(0);
});

it("uses the chosen DNS and billing grants for managed and manual roles", () => {
  const selected = { readBilling: "on", manageDns: "on" };
  expect(awsRoleCommand({ externalId }, selected)).toContain("ManageDns=true ReadBilling=true");
  expect(awsRoleCommand({ externalId }, {})).not.toMatch(/(?:ManageDns|ReadBilling)=true/);
  expect(template.Resources.ManageDnsPolicy.Condition).toBe("ManageDnsEnabled");
  expect(template.Resources.ReadBillingPolicy.Condition).toBe("ReadBillingEnabled");
  const base = awsManualPolicy(roleArn, {})!;
  expect(base).toContain("ec2:DescribeInstanceTypeOfferings");
  expect(base).toContain("arn:aws:cloudformation:*:111122223333:stack/os-*/*");
  expect(base).not.toMatch(/Fn::Sub|route53:|ce:GetCost/);
  expect(awsManualPolicy(roleArn, selected)).toContain("route53:ChangeResourceRecordSets");
  expect(awsManualPolicy(roleArn, selected)).toContain("ce:GetCostAndUsage");
  expect(awsManualPolicy("invalid", selected)).toBeUndefined();
});

it("limits the restricted S3 grant to dedicated backup buckets in this account", () => {
  const policy = JSON.parse(awsManualPolicy(roleArn, {})!);
  const bucket = "arn:aws:s3:::openship-backup-" + "?".repeat(32);
  const grants = policy.Statement.filter((statement: { Action: string | string[] }) =>
    [statement.Action].flat().some(action => action.startsWith("s3:")),
  );
  expect(grants.map((grant: { Resource: string }) => grant.Resource)).toEqual([
    bucket, bucket, bucket, bucket + "/*",
  ]);
  expect(grants[0].Condition.Null).toEqual({ "aws:RequestTag/openship:backup": "false" });
  expect(grants[3].Condition.StringEquals).toEqual({ "s3:ResourceAccount": "111122223333" });
  expect(grants[3].Action).toEqual(["s3:GetObject", "s3:PutObject", "s3:DeleteObject", "s3:AbortMultipartUpload"]);
  expect(JSON.stringify(grants)).not.toMatch(/s3:(DeleteBucket|PutBucket|\*)/);
});

it("attaches the account-wide policy only to the deployment role on an explicit grant", () => {
  const role = template.Resources.DeploymentRole.Properties;
  expect(role.ManagedPolicyArns["Fn::If"]).toEqual([
    "AdministratorEnabled",
    [AWS_ADMINISTRATOR_POLICY_ARN],
    { Ref: "AWS::NoValue" },
  ]);
  expect(template.Conditions.AdministratorEnabled).toEqual({
    "Fn::Equals": [{ Ref: "AdministratorAccess" }, "true"],
  });
  expect(template.Parameters.AdministratorAccess.Default).toBe("false");
  for (const [value, expected] of [
    ["on", "true"],
    ["off", "false"],
    ["", "false"],
  ]) {
    const fields = { administratorAccess: value };
    expect(awsRoleCommand({ externalId }, fields)).toContain("AdministratorAccess=" + expected);
    expect(awsRoleCommand({ externalId }, fields, roleArn)).toContain(
      JSON.stringify({ ParameterKey: "AdministratorAccess", ParameterValue: expected }),
    );
  }
  expect(JSON.parse(awsManualPolicy(roleArn, {})!).Statement).toContainEqual({
    Effect: "Allow",
    Action: "iam:ListAttachedRolePolicies",
    Resource: roleArn,
  });
});

it.each(["ready", "limited", "propagating", "key-policy", "binding-denied", "account-collision"] as const)(
  "runs Google setup with a local gcloud fixture when %s",
  (outcome) => {
    const script = `exec 3>&2
      sleep() { :; }
      openssl() { echo abcdefabcdef; }
      gcloud() {
        local command="$1 $2"
        case "$command" in
          "config get-value") echo fixture-project ;;
          "services enable") [[ "$*" == *"--project=fixture-project"* ]] ;;
          "iam service-accounts")
            case "$3" in
              create) [[ "$OUTCOME" != account-collision ]] ;;
              keys)
                [[ "$4" == create && "$OUTCOME" != key-policy ]] || { echo "key policy denied" >&2; return 1; }
                [[ "$*" == *"--iam-account=openship-abcdefabcdef@fixture-project.iam.gserviceaccount.com"* ]] || return 1
                printf '%s\\n' "$5" >&3
                printf '%s\\n' "$GCP_FIXTURE_KEY" > "$5"
                ;;
              delete) echo "cleaned up service account $4" >&3 ;;
              *) return 1 ;;
            esac ;;
          "projects add-iam-policy-binding")
            [[ "$*" == *"fixture-project --member=serviceAccount:openship-abcdefabcdef@fixture-project.iam.gserviceaccount.com --role=$EXPECTED_ROLE --condition=None"* && "$OUTCOME" != binding-denied ]] ;;
          "compute project-info") [[ -s "$CLOUDSDK_AUTH_CREDENTIAL_FILE_OVERRIDE" && "$OUTCOME" != propagating ]] ;;
          *) return 1 ;;
        esac
      }`;
    const key = {
      type: "service_account",
      project_id: "fixture-project",
      client_email: "openship-abcdefabcdef@fixture-project.iam.gserviceaccount.com",
      private_key: "-----BEGIN PRIVATE KEY-----\nfixture\n-----END PRIVATE KEY-----\n",
      token_uri: "https://unused.invalid/",
    };
    const result = spawnSync("bash", [], {
      input: script + "\n" + googleConnectionCommand({ administratorAccess: outcome === "limited" ? "off" : "on" }),
      encoding: "utf8",
      env: { NODE_ENV: "test", PATH: process.env.PATH, OUTCOME: outcome, EXPECTED_ROLE: outcome === "limited" ? "roles/compute.admin" : "roles/owner", GCP_FIXTURE_KEY: JSON.stringify(key) },
    });
    expect(result.stderr).not.toContain("BEGIN PRIVATE KEY");
    if (outcome === "ready" || outcome === "limited" || outcome === "propagating") {
      expect(result.status, result.stderr).toBe(0);
      expect(result.stderr).not.toContain("cleaned up");
      const json = result.stdout.trimEnd().split("\n").at(-1)!;
      const parsed = parseGoogleConnection(json)!;
      expect(parsed.projectId).toBe(key.project_id);
      expect(JSON.parse(parsed.serviceAccountKey)).toEqual({
        type: key.type,
        client_email: key.client_email,
        private_key: key.private_key,
      });
      expect(result.stdout.includes("same JSON")).toBe(outcome === "propagating");
      expect(json).not.toContain("token_uri");
    } else {
      expect(result.status).not.toBe(0);
      expect(result.stdout).not.toContain("BEGIN PRIVATE KEY");
      expect(result.stderr.includes("cleaned up service account")).toBe(
        outcome !== "account-collision",
      );
    }
    const keyPath = result.stderr.split("\n").find((line) => line.endsWith("/key.json"));
    if (keyPath) expect(existsSync(keyPath)).toBe(false);
  },
);

it.each([
  { groups: "web", reply: "", selected: "web", owner: true },
  { groups: "web", reply: "", selected: "web", owner: false },
  { groups: "dev\nproduction", reply: "2", selected: "production" },
  { groups: "denied", reply: "team", selected: "team" },
  { groups: "", reply: "", selected: undefined },
])(
  "scopes the Azure connection to the selected group for $groups",
  ({ groups, reply, selected, owner }) => {
    const script = `az() {
    case "$1 $2" in
      "group list") [[ "$GROUPS_FIXTURE" != denied ]] && printf '%s\\n' "$GROUPS_FIXTURE" ;;
      "group show") [[ "$4" == "$EXPECTED_GROUP" ]] && echo "/subscriptions/$SUBSCRIPTION/resourceGroups/$4" ;;
      "ad sp") [[ "$*" == *"--role $EXPECTED_ROLE --scopes $EXPECTED_SCOPE "* ]] &&
        printf '{"tenant":"%s","appId":"%s","password":"fixture-only"}\\n' "$TENANT" "$CLIENT" ;;
      *) return 1 ;;
    esac
  }`;
    const subscription = crypto.randomUUID(),
      tenant = crypto.randomUUID(),
      client = crypto.randomUUID();
    const result = spawnSync("bash", [], {
      input: script + "\n" + azureConnectionCommand({ administratorAccess: owner ? "on" : "off" }).replaceAll("</dev/tty", '<<< "$REPLY_FIXTURE"'),
      encoding: "utf8",
      env: {
        NODE_ENV: "test",
        PATH: process.env.PATH,
        GROUPS_FIXTURE: groups,
        EXPECTED_ROLE: owner ? "Owner" : "Contributor",
        EXPECTED_SCOPE: owner ? "/subscriptions/" + subscription : `/subscriptions/${subscription}/resourceGroups/${selected}`,
        REPLY_FIXTURE: reply,
        EXPECTED_GROUP: selected ?? "",
        SUBSCRIPTION: subscription,
        TENANT: tenant,
        CLIENT: client,
      },
    });
    if (selected) {
      expect(result.status, result.stderr).toBe(0);
      expect(parseAzureConnection(result.stdout.trimEnd().split("\n").at(-1)!)).toEqual({
        tenantId: tenant,
        subscriptionId: subscription,
        resourceGroup: selected,
        clientId: client,
        clientSecret: "fixture-only",
      });
    } else {
      expect(result.status).not.toBe(0);
      expect(result.stderr).toContain("Create a resource group");
      expect(result.stdout).not.toContain("fixture-only");
    }
  },
);
