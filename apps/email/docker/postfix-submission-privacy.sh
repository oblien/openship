#!/usr/bin/env bash
# Strip client-identifying headers from mail submitted on 587/465 (issue #818).
# Runs on every boot, so an install with a persisted /etc/postfix gets it too.
#
# The rules sit on a cleanup service that only the two submission listeners use:
# in main.cf they would also strip these headers from INBOUND mail. cleanup runs
# before the amavis content filter, so DKIM signs the scrubbed message.
set -euo pipefail
checks=/etc/postfix/openship_submission_header_checks
cat > "$checks" <<'EOF'
/^(User-Agent|X-Mailer|X-Android-Message-ID):/ IGNORE
EOF
# Same flags (chroot included) as the stock cleanup service.
postconf -M "submission-cleanup/unix=$(postconf -M cleanup/unix | sed 's/^cleanup/submission-cleanup/')"
# Keep the operator's own header_checks. A master.cf -o value cannot hold spaces.
existing="$(postconf -h header_checks | tr -s ' ,' ',' | sed 's/^,//; s/,$//')"
postconf -P "submission-cleanup/unix/header_checks=${existing:+$existing,}pcre:$checks"
postconf -P \
  'submission/inet/cleanup_service_name=submission-cleanup' \
  '465/inet/cleanup_service_name=submission-cleanup'
