# Openship — recover the real client address from a trusted front proxy.
#
# GENERATED. Source: packages/adapters/src/infra/edge-real-ip.ts
#
# Without this, remote_addr is the PROXY on any box behind Cloudflare or a load
# balancer, which silently breaks four things at once: visitor country resolves to
# the PoP, distinct-visitor counts collapse toward the number of PoPs, per-IP rate
# limits put the whole planet behind one PoP in a single bucket, and IP bans ban a
# PoP instead of a visitor.
#
# set_real_ip_from does NOT mean 'trust this header'. It means 'trust this header
# only when the TCP peer is one of these addresses'. Someone hitting the origin
# directly with a forged header is not connecting FROM Cloudflare, so the header is
# ignored and their real address stands. The trust is anchored to who opened the
# socket, which a client cannot forge.
#
# The header is CF-Connecting-IP.
# Cloudflare OVERWRITES CF-Connecting-IP, so its value holds nothing the client
# supplied. It deliberately is NOT X-Forwarded-For: Cloudflare APPENDS to that
# one, so XFF arrives as '<client-controlled>, <real client>' and reading it
# left-to-right would let a visitor choose their own apparent address — and
# with it their rate-limit bucket and which ban rules miss them.

real_ip_header CF-Connecting-IP;

# Walk a multi-hop header from the RIGHT, skipping trusted addresses. Inert for a
# single-value header like CF-Connecting-IP; load-bearing for X-Forwarded-For, where
# the left-hand entries are whatever the client sent.
real_ip_recursive on;

# Cloudflare's published edge ranges (15 v4 + 7 v6).
set_real_ip_from 173.245.48.0/20;
set_real_ip_from 103.21.244.0/22;
set_real_ip_from 103.22.200.0/22;
set_real_ip_from 103.31.4.0/22;
set_real_ip_from 141.101.64.0/18;
set_real_ip_from 108.162.192.0/18;
set_real_ip_from 190.93.240.0/20;
set_real_ip_from 188.114.96.0/20;
set_real_ip_from 197.234.240.0/22;
set_real_ip_from 198.41.128.0/17;
set_real_ip_from 162.158.0.0/15;
set_real_ip_from 104.16.0.0/13;
set_real_ip_from 104.24.0.0/14;
set_real_ip_from 172.64.0.0/13;
set_real_ip_from 131.0.72.0/22;
set_real_ip_from 2400:cb00::/32;
set_real_ip_from 2606:4700::/32;
set_real_ip_from 2803:f800::/32;
set_real_ip_from 2405:b500::/32;
set_real_ip_from 2405:8100::/32;
set_real_ip_from 2a06:98c0::/29;
set_real_ip_from 2c0f:f248::/32;
