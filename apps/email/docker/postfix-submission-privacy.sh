#!/usr/bin/env bash
# Filter only the submitting client's headers, before the Amavis signing hop.
# An existing mail volume may have its own routing and content policy.
set -euo pipefail

service=openship-submission-cleanup
default=$(postconf -xh cleanup_service_name)
listeners=()
managed=()
for listener in submission/inet 465/inet; do
  [[ -n $(postconf -M "$listener" 2>/dev/null) ]] || continue
  key=$listener/cleanup_service_name
  current=$(postconf -Pxh "$key" 2>/dev/null)
  case ${current:-$default} in
    cleanup) listeners+=("$key=$service") ;;
    "$service") managed+=("$key") ;;
    *) echo "Preserving custom cleanup service on $listener" >&2 ;;
  esac
done
(( ${#listeners[@]} || ${#managed[@]} )) || exit 0

cleanup=$(postconf -M cleanup/unix)
# An operator can change the inherited policy after an earlier boot. Remove
# only the overrides we own so those listeners pick up the new policy too.
if [[ $default != cleanup || $cleanup == *header_checks=* ]]; then
  echo "Preserving custom Postfix cleanup policy" >&2
  if (( ${#managed[@]} )); then postconf -PX "${managed[@]}"; fi
  exit 0
fi
[[ $cleanup == 'cleanup '* ]] || exit 1

# Postfix defaults both MIME and attached-message checks to $header_checks.
# Resolve the original values before overriding it. Long-form master.cf options
# preserve whitespace inside inline maps, including the operator's PCRE rules.
headers=$(postconf -xh header_checks)
mime=$(postconf -xh mime_header_checks)
nested=$(postconf -xh nested_header_checks)
privacy='pcre:{ { /^(User-Agent|X-Mailer|X-Android-Message-ID):/ IGNORE } }'
postconf -M "$service/unix=$service${cleanup#cleanup} \
  -o { header_checks = ${headers:+$headers, }$privacy } \
  -o { mime_header_checks = $mime } \
  -o { nested_header_checks = $nested }"
if (( ${#listeners[@]} )); then postconf -P "${listeners[@]}"; fi
