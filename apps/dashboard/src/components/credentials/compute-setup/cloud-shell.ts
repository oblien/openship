import {
  AWS_IAM_ROLE_ARN,
  CLOUD_ACCOUNTS,
  isGoogleProjectId,
  isGoogleServiceAccountKey,
  cloudAccountBillingAccess,
  cloudAccountDnsEnabled,
  isAzureAccountId,
  isAzureResourceGroupName,
  type CredentialProvider,
} from "@repo/core";
import roleTemplate from "./aws/aws-role.json";

export const awsCloudShellUrl = "https://console.aws.amazon.com/cloudshell/home";

const servicePolicies = [
  {
    parameter: "ManageDns",
    enabled: cloudAccountDnsEnabled,
    statements: roleTemplate.Resources.ManageDnsPolicy.Properties.PolicyDocument.Statement,
  },
  {
    parameter: "ReadBilling",
    enabled: (fields: Readonly<Record<string, string>>) =>
      cloudAccountBillingAccess("aws", fields) === "account",
    statements: roleTemplate.Resources.ReadBillingPolicy.Properties.PolicyDocument.Statement,
  },
];

/** The IAM document for externally managed roles uses the same grants as CloudFormation. */
export function awsManualPolicy(roleArn: string, fields: Readonly<Record<string, string>>) {
  const account = AWS_IAM_ROLE_ARN.exec(roleArn)?.[1];
  if (!account) return;
  const base = roleTemplate.Resources.DeploymentRole.Properties.Policies[0].PolicyDocument;
  return JSON.stringify(
    {
      ...base,
      Statement: [
        ...base.Statement,
        ...roleTemplate.Resources.RoleInspectionPolicy.Properties.PolicyDocument.Statement.map(
          (statement) => ({ ...statement, Resource: roleArn }),
        ),
        ...servicePolicies
          .filter((policy) => policy.enabled(fields))
          .flatMap((policy) => policy.statements),
      ],
    },
    (_, value) => value?.["Fn::Sub"]?.replaceAll("${AWS::AccountId}", account) ?? value,
    2,
  );
}

const resultHeading = `result_heading() {
  local accent='' reset=''
  if [[ -t 1 && -z "\${NO_COLOR:-}" && "\${TERM:-dumb}" != dumb ]]; then
    accent=$'\\033[1;32m'
    reset=$'\\033[0m'
  fi
  printf '\\n%s━━ OpenShip · %s ━━%s\\n' "$accent" "$1" "$reset"
}`;

// Check the stack-owned IAM user before changing an existing role, and resolve it
// again after deployment before issuing a key. AWS enforces the limit on creation.
const checkWorkspaceKeySlot = `check_key_slot() {
  local count
  user=$(aws cloudformation describe-stack-resource --region us-east-1 --stack-name "$stack" --logical-resource-id ConnectionUser --query StackResourceDetail.PhysicalResourceId --output text)
  [[ "$user" != None && "$user" =~ ^[a-zA-Z0-9_+=,.@-]{1,64}$ ]] || { echo "AWS did not return the workspace IAM user." >&2; exit 1; }
  count=$(aws iam list-access-keys --user-name "$user" --query 'length(AccessKeyMetadata)' --output text)
  case "$count" in
    0|1) ;;
    2) echo "Both key slots for $user are in use. Use your saved OpenShip connection or free an unused key in IAM and retry." >&2; exit 1 ;;
    *) echo "AWS could not confirm how many keys exist for the workspace user." >&2; exit 1 ;;
  esac
}`;

const printWorkspaceCredentials = `check_key_slot
connection=$(aws iam create-access-key --user-name "$user" --output json | jq -ce --arg role "$role" '.AccessKey | select((.AccessKeyId | length) > 0 and (.SecretAccessKey | length) > 0) | {roleArn: $role, accessKeyId: .AccessKeyId, secretAccessKey: .SecretAccessKey}')
result_heading "AWS credentials ready"
echo "Paste the private JSON line below into Credentials in OpenShip, then choose Verify and connect."
printf '\\n%s\\n' "$connection"`;

/** A configured controller only needs the role ARN. A standalone host imports one scoped key. */
export function awsRoleCommand(
  trust: CredentialProvider["awsTrust"],
  fields: Readonly<Record<string, string>> = {},
  existingRole?: string,
) {
  if (!trust || !/^openship-[a-f0-9]{64}$/.test(trust.externalId)) return;
  if (trust.principalArn && !AWS_IAM_ROLE_ARN.test(trust.principalArn)) return;
  if (existingRole !== undefined && !AWS_IAM_ROLE_ARN.test(existingRole)) return;
  const administrator = fields.administratorAccess === "on";
  const grants = servicePolicies.map(({ parameter, enabled }) => ({
    ParameterKey: parameter,
    ParameterValue: String(enabled(fields)),
  }));
  grants.push({
    ParameterKey: "AdministratorAccess",
    ParameterValue: String(administrator),
  });
  // CloudFormation keeps the previous value of omitted parameters when reusing a stack.
  const requested = grants.map((grant) => grant.ParameterKey + "=" + grant.ParameterValue);
  const parameters = trust.principalArn
    ? `'TrustedPrincipal=${trust.principalArn}'`
    : "WorkspaceCredentials=true";
  return [
    "(",
    "set +x",
    "set -euo pipefail",
    'export AWS_PAGER="" AWS_CLI_AUTO_PROMPT=off',
    resultHeading,
    ...(!existingRole && !trust.principalArn ? [checkWorkspaceKeySlot] : []),
    `workspace='${trust.externalId}'`,
    `stack='OpenShipAccess-${trust.externalId.slice(9, 25)}'`,
    "template=$(mktemp)",
    "trap 'rm -f \"$template\"' EXIT",
    "cat > \"$template\" <<'OPENSHIP_ROLE'",
    JSON.stringify(roleTemplate, null, 2),
    "OPENSHIP_ROLE",
    ...(existingRole
      ? [
          `expected='${existingRole}'`,
          'current=$(aws cloudformation describe-stacks --region us-east-1 --stack-name "$stack" --output json)',
          `jq -e --arg role "$expected" --arg workspace "$workspace" '.Stacks | length == 1 and (.[0] | any(.Outputs[]; .OutputKey == "RoleArn" and .OutputValue == $role) and any(.Parameters[]; .ParameterKey == "WorkspaceId" and .ParameterValue == $workspace))' <<< "$current" >/dev/null || { echo "This stack does not own the selected workspace role. Use the manual IAM policy." >&2; exit 1; }`,
          // Address the inspected stack by its immutable ID. update-stack never creates a missing stack.
          `stack_id=$(jq -er '.Stacks[0].StackId' <<< "$current")`,
          `parameters=$(jq -c --argjson grants '${JSON.stringify(grants)}' '([.Stacks[0].Parameters[].ParameterKey] - [$grants[].ParameterKey] | map({ParameterKey: ., UsePreviousValue: true})) + $grants' <<< "$current")`,
          'if result=$(aws cloudformation update-stack --region us-east-1 --stack-name "$stack_id" --template-body "file://$template" --capabilities CAPABILITY_IAM --parameters "$parameters" 2>&1); then',
          '  aws cloudformation wait stack-update-complete --region us-east-1 --stack-name "$stack_id"',
          'elif [[ "$result" != *"No updates are to be performed"* ]]; then echo "$result" >&2; exit 1; fi',
          'result_heading "AWS permissions applied"',
          'echo "Return to the saved OpenShip connection and verify access."',
        ]
      : [
          // Adding a connection can target a role already used by other connections in this workspace.
          'if current=$(aws cloudformation describe-stacks --region us-east-1 --stack-name "$stack" --output json 2>&1); then',
          `  jq -e --arg workspace "$workspace" '.Stacks | length == 1 and (.[0].Parameters | any(.ParameterKey == "WorkspaceId" and .ParameterValue == $workspace))' <<< "$current" >/dev/null || { echo "This stack belongs to a different workspace." >&2; exit 1; }`,
          ...(!trust.principalArn
            ? [
                `  if jq -e '.Stacks[0].Parameters | any(.ParameterKey == "WorkspaceCredentials" and .ParameterValue == "true")' <<< "$current" >/dev/null; then check_key_slot; fi`,
              ]
            : []),
          `  changes=$(jq -r --argjson grants '${JSON.stringify(grants)}' '
    (.Stacks[0].Parameters | map({key: .ParameterKey, value: .ParameterValue}) | from_entries) as $previous
    | $grants[] | select(($previous[.ParameterKey] // "false") != .ParameterValue)
    | "  " + .ParameterKey + " → " + .ParameterValue' <<< "$current")`,
          '  if [[ -n "$changes" ]]; then',
          '    echo "Applying selected permissions to the shared workspace role"',
          '    printf "%s\\n" "$changes"',
          "  fi",
          'elif [[ "$current" != *"(ValidationError)"*"does not exist"* ]]; then echo "$current" >&2; exit 1; fi',
          trust.principalArn
            ? 'echo "Keep CloudShell open until AWS prints the deployment role ARN."'
            : 'echo "Keep CloudShell open until AWS finishes setup and prints the JSON credentials."',
          `aws cloudformation deploy --region us-east-1 --stack-name "$stack" --template-file "$template" --capabilities CAPABILITY_IAM --no-fail-on-empty-changeset --parameter-overrides "WorkspaceId=$workspace" ${[parameters, ...requested].join(" ")}`,
          "role=$(aws cloudformation describe-stacks --region us-east-1 --stack-name \"$stack\" --query 'Stacks[0].Outputs[?OutputKey==`RoleArn`].OutputValue | [0]' --output text)",
          '[[ "$role" == arn:aws:iam::*:role/* ]] || { echo "AWS did not return a deployment role ARN." >&2; exit 1; }',
          trust.principalArn
            ? 'result_heading "AWS role ready"\necho "Paste the ARN below into Deployment role ARN in OpenShip, then choose Verify and connect."\nprintf \'\\n%s\\n\' "$role"'
            : printWorkspaceCredentials,
        ]),
    ")",
  ].join("\n");
}

/** A fresh identity keeps each connection's keys and IAM grant independent. */
export function googleConnectionCommand(fields: Readonly<Record<string, string>>) {
  const role = fields.administratorAccess === "on" ? "roles/owner" : "roles/compute.admin";
  return `(
set +x
set -euo pipefail
umask 077
export CLOUDSDK_CORE_LOG_HTTP=false
${resultHeading}
project=$(gcloud config get-value project 2>/dev/null)
if [[ -z "$project" || "$project" == "(unset)" ]]; then
  read -r -p "Google Cloud project ID to connect: " project </dev/tty
fi
[[ "$project" =~ ^[a-z][a-z0-9-]{4,28}[a-z0-9]$ ]] || { echo "Enter a valid Google Cloud project ID." >&2; exit 1; }
echo "Connecting OpenShip to $project with ${role}. Keep Cloud Shell open until the credentials appear."
gcloud services enable compute.googleapis.com iam.googleapis.com cloudresourcemanager.googleapis.com --project="$project" --quiet
account="openship-$(openssl rand -hex 6)"
email="$account@$project.iam.gserviceaccount.com"
work=$(mktemp -d)
created=false
bound=false
keep=false
cleanup() {
  if [[ "$created" == true && "$keep" == false ]]; then
    if [[ "$bound" == true ]]; then
      gcloud projects remove-iam-policy-binding "$project" --member="serviceAccount:$email" --role=${role} --condition=None --quiet >/dev/null || echo "Check the ${role} grant for $email." >&2
    fi
    gcloud iam service-accounts delete "$email" --project="$project" --quiet >/dev/null || echo "Remove the unfinished service account $email in IAM." >&2
  fi
  rm -f "$work/key.json" "$work/error"
  rmdir "$work"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
# A newly created service account can take a few seconds to appear in other Google APIs.
when_visible() {
  local delay
  for delay in 0 2 4 8 16 30; do
    sleep "$delay"
    if "$@" 2>"$work/error"; then return 0; fi
    grep -Eiq 'NOT_FOUND|does not exist|not found' "$work/error" || break
  done
  cat "$work/error" >&2
  return 1
}
gcloud iam service-accounts create "$account" --display-name="OpenShip project connection" --project="$project" --quiet
created=true
when_visible gcloud iam service-accounts keys create "$work/key.json" --iam-account="$email" --project="$project" --key-file-type=json --quiet
connection=$(jq -ce --arg project "$project" --arg email "$email" 'select(.project_id == $project and .client_email == $email and .type == "service_account" and (.private_key | startswith("-----BEGIN PRIVATE KEY-----"))) | {type,project_id,client_email,private_key}' "$work/key.json")
when_visible gcloud projects add-iam-policy-binding "$project" --member="serviceAccount:$email" --role=${role} --condition=None --quiet >/dev/null
bound=true
echo "Waiting for the new service account to access Compute Engine…"
confirmed=false
for delay in 0 5 10 20 30 30; do
  sleep "$delay"
  if CLOUDSDK_AUTH_CREDENTIAL_FILE_OVERRIDE="$work/key.json" gcloud compute project-info describe --project="$project" --quiet >/dev/null 2>&1; then confirmed=true; break; fi
done
result_heading "Google Cloud credentials"
if [[ "$confirmed" != true ]]; then echo "Google has accepted the grant. If verification needs more time, retry it with this same JSON."; fi
echo "Copy the private JSON line below, return to OpenShip and choose Verify and connect."
printf '\\n%s\\n' "$connection"
keep=true
)`;
}

export function azureConnectionCommand(fields: Readonly<Record<string, string>>) {
  const owner = fields.administratorAccess === "on";
  return `(
set +x
set -euo pipefail
${resultHeading}
group=""
if names=$(az group list --query 'sort_by(@, &name)[].name' --only-show-errors --output tsv); then
  [[ -n "$names" ]] || { echo "Create a resource group in the intended Azure subscription, then run this command again." >&2; exit 1; }
  groups=()
  while IFS= read -r name; do groups+=("$name"); done <<< "$names"
  if (( \${#groups[@]} == 1 )); then
    group=\${groups[0]}
  else
    PS3="Choose the resource group to connect (number): "
    select group in "\${groups[@]}"; do
      [[ -n "$group" ]] && break
      echo "Choose a number from the list." >&2
    done </dev/tty
    [[ -n "$group" ]] || exit 1
  fi
else
  read -r -p "Existing Azure resource group: " group </dev/tty
fi
scope=$(az group show --name "$group" --query id --output tsv)
[[ "$scope" =~ ^/subscriptions/[^/]+/resourceGroups/[^/]+$ ]]
subscription=$(cut -d/ -f3 <<< "$scope")
echo "Granting OpenShip ${owner ? 'Owner on subscription $subscription' : 'Contributor on resource group $group'}. Keep Cloud Shell open until the credentials appear."
connection=$(az ad sp create-for-rbac --role ${owner ? 'Owner --scopes "/subscriptions/$subscription"' : 'Contributor --scopes "$scope"'} --only-show-errors --output json |
  jq -ce --arg subscription "$subscription" --arg group "$group" '{tenantId: .tenant, subscriptionId: $subscription, resourceGroup: $group, clientId: .appId, clientSecret: .password} | select(all(.[]; type == "string" and length > 0))')
result_heading "Azure credentials ready"
echo "Copy the private JSON line below, paste it into Credentials in OpenShip, then choose Verify and connect."
printf '%s\\n' "$connection"
)`;
}

function readConnection(text: string): Record<string, unknown> | undefined {
  if (text.length > 16384) return;
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch {
    // Clipboard text is user input and may be incomplete.
    return;
  }
  if (!data || typeof data !== "object" || Array.isArray(data)) return;
  return data as Record<string, unknown>;
}

export function parseAwsConnection(text: string): Record<string, string> | undefined {
  const { roleArn, accessKeyId, secretAccessKey } = readConnection(text) ?? {};
  if (
    typeof roleArn !== "string" ||
    !AWS_IAM_ROLE_ARN.test(roleArn) ||
    typeof accessKeyId !== "string" ||
    !/^AKIA[A-Z0-9]{16}$/.test(accessKeyId) ||
    typeof secretAccessKey !== "string" ||
    !/^[A-Za-z0-9/+=]{40}$/.test(secretAccessKey)
  )
    return;
  return { roleArn, accessKeyId, secretAccessKey };
}

export function parseAzureConnection(text: string): Record<string, string> | undefined {
  const { tenantId, subscriptionId, resourceGroup, clientId, clientSecret } =
    readConnection(text) ?? {};
  if (
    !isAzureAccountId(tenantId) ||
    !isAzureAccountId(subscriptionId) ||
    !isAzureAccountId(clientId) ||
    !isAzureResourceGroupName(resourceGroup) ||
    typeof clientSecret !== "string" ||
    !clientSecret.trim()
  )
    return;
  return { tenantId, subscriptionId, resourceGroup, clientId, clientSecret };
}

export function parseGoogleConnection(text: string): Record<string, string> | undefined {
  const key = readConnection(text);
  if (
    !isGoogleServiceAccountKey(key) ||
    !isGoogleProjectId(key.project_id) ||
    !/^-----BEGIN PRIVATE KEY-----\r?\n[\s\S]+\n-----END PRIVATE KEY-----$/.test(
      key.private_key.trim(),
    )
  )
    return;
  return {
    projectId: key.project_id,
    serviceAccountKey: JSON.stringify({
      type: key.type,
      client_email: key.client_email,
      private_key: key.private_key,
    }),
  };
}

/** One description drives the header tabs, command, paste field, and verification button. */
export function connectionShell(schema: CredentialProvider) {
  switch (schema.id) {
    case CLOUD_ACCOUNTS.aws.credential: {
      const trust = schema.awsTrust;
      if (!trust) return;
      return {
        url: awsCloudShellUrl,
        command: (fields: Readonly<Record<string, string>>) => awsRoleCommand(trust, fields),
        intro: trust.principalArn ? "aws" : "awsSource",
        instructions: "runShell",
        sample: trust.principalArn ? "arn:aws:iam::…" : '{ "roleArn": … }',
        parse: trust.principalArn ? undefined : parseAwsConnection,
      } as const;
    }
    case CLOUD_ACCOUNTS.azure.credential:
      return {
        url: "https://shell.azure.com/bash",
        command: azureConnectionCommand,
        intro: "azure",
        instructions: "runAzure",
        sample: '{ "tenantId": … }',
        parse: parseAzureConnection,
      } as const;
    case CLOUD_ACCOUNTS.gcp.credential:
      return {
        url: "https://shell.cloud.google.com/",
        command: googleConnectionCommand,
        intro: "gcp",
        instructions: "runShell",
        sample: '{ "project_id": … }',
        parse: parseGoogleConnection,
      } as const;
  }
}
export type ConnectionShell = NonNullable<ReturnType<typeof connectionShell>>;
