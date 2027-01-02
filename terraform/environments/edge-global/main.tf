# =============================================================================
# Shogo — Edge Global (Cloudflare-only)
# =============================================================================
# Cloudflare edge resources that don't belong to any single OCI region and
# don't share state with the regional LB topology in production-global.
# Currently:
#
#   install.shogo.ai     -> serves packages/shogo-worker/install.{sh,ps1}
#   releases.shogo.ai    -> resolves /cli/<channel>/shogo-<target>.<ext>(.sha256)?
#                           and /desktop/<channel>/<platform-arch>/<version>
#                           to the matching v* GitHub Release asset
#
# Kept separate from production-global so the install/releases Workers
# can be applied via the edge-global releases workflow (S3 backend)
# without needing to first migrate production-global's existing local
# state (which already owns studio.shogo.ai / docs.shogo.ai / the tunnel
# A records) into OCI Object Storage.
# =============================================================================

terraform {
  required_version = ">= 1.5"

  required_providers {
    cloudflare = {
      source  = "cloudflare/cloudflare"
      version = "~> 4.0"
    }
  }

  # Remote state on OCI Object Storage (S3-compat), same bucket as the
  # OCI envs. Endpoint is supplied via -backend-config at init time:
  #   terraform init -backend-config="endpoint=$OCI_S3_ENDPOINT"
  # Credentials come from $AWS_ACCESS_KEY_ID / $AWS_SECRET_ACCESS_KEY
  # (GH secrets OCI_S3_ACCESS_KEY / OCI_S3_SECRET_KEY).
  backend "s3" {
    bucket = "shogo-tfstate"
    key    = "edge-global/terraform.tfstate"
    region = "us-ashburn-1"

    skip_credentials_validation = true
    skip_metadata_api_check     = true
    skip_region_validation      = true
    skip_requesting_account_id  = true
    force_path_style            = true
  }
}

provider "cloudflare" {
  api_token = var.cloudflare_api_token
}

locals {
  # SHO-757 — the Studio/API hosts the /api/admin* WAF block applies to (prod and
  # staging; `learn.shogo.ai`-style reserved hostnames serve a customer project's
  # own /api/*, so they are deliberately not in this set).
  admin_block_hosts = [
    "studio.shogo.ai",
    "api.shogo.ai",
    "eu.studio.shogo.ai",
    "tunnel.shogo.ai",
    "eu.tunnel.shogo.ai",
    "studio.staging.shogo.ai",
    "api-staging.shogo.ai",
    "tunnel.staging.shogo.ai",
  ]

  # The rule only exists once there is both a mode and an allow-list to allow.
  admin_block_enabled = var.admin_block_mode != "off" && length(var.admin_allowed_ips) > 0
  admin_block_action  = var.admin_block_mode == "log" ? "log" : "block"

  # Cloudflare normalizes the incoming URL by default (percent-decodes
  # unreserved bytes, removes dot segments, merges `//`, turns `\` into `/`), so
  # `http.request.uri.path` already resolves every one of those forms — the
  # lower() makes the match case-insensitive. The raw-path clauses are the
  # belt-and-braces copy for a zone whose normalization setting is off, and
  # cover `%2f` (a reserved byte normalization leaves encoded).
  admin_block_expression = join(" and ", [
    "(http.host in {${join(" ", [for h in local.admin_block_hosts : "\"${h}\""])}})",
    "(starts_with(lower(http.request.uri.path), \"/api/admin\") or (starts_with(lower(raw.http.request.uri.path), \"/api/\") and contains(lower(raw.http.request.uri.path), \"admin\")) or contains(lower(raw.http.request.uri.path), \"%2fadmin\") or contains(lower(raw.http.request.uri.path), \"%61dmin\"))",
    "not ip.src in {${join(" ", var.admin_allowed_ips)}}",
  ])
}

module "install_shogo_ai" {
  source = "../../modules/install-shogo-ai"

  cloudflare_account_id = var.cloudflare_account_id
  cloudflare_zone_id    = var.cloudflare_zone_id
  domain                = "shogo.ai"
  github_token          = var.github_token
  environment           = "production"
}

# =============================================================================
# Preview Router — per-project preview routing without per-preview DNS records
# =============================================================================
# Replaces the per-preview `preview--{id}.shogo.ai` A records (which hit the
# zone's 200-record quota, CF error 81045) with a Worker + KV that
# resolveOverrides each preview (`{projectId}.preview.shogo.ai`) to its hosting
# region's Kourier LB. Lives here (not production-global) so it can be applied
# via the standard terraform.yml CI flow on the S3 backend. See
# modules/preview-router and docs/preview-router.md.
module "preview_router" {
  source = "../../modules/preview-router"

  environment           = "production"
  cloudflare_account_id = var.cloudflare_account_id
  cloudflare_zone_id    = var.cloudflare_zone_id
  zone_name             = "shogo.ai"
  preview_base_domain   = "preview.shogo.ai"

  # Region code (the value the API writes to KV from REGION_ID) -> Kourier LB IP.
  region_anchors = {
    us = var.us_lb_ip
    eu = var.eu_lb_ip
  }
  default_region = "us"

  # Wake-on-visit: a preview's Knative DomainMapping + pod are created lazily by
  # the API (getProjectPodUrl), so a preview that was never opened in Studio — or
  # one that has since scaled to zero — has nothing for Kourier to route to.
  # Pointing the Worker at the production API makes it serve a loading
  # interstitial on first navigation that polls `GET /api/preview/{projectId}/wake`
  # and reloads once the pod is ready, instead of erroring.
  api_wake_origin = "https://studio.shogo.ai"

  # Shared secret the Worker sends to the API on the preview render proxies.
  edge_proxy_secret = var.edge_proxy_secret
}

# =============================================================================
# Worker M2M API — bot-mitigation exception (issue #783)
# =============================================================================
# `shogo worker start` runs headless on cloud/datacenter hosts (Oracle Cloud,
# AWS, GCP, …). Those source ASNs are categorized as "Hosting" by Cloudflare's
# bot heuristics, and the worker's requests are non-browser (Node/Bun `fetch`,
# no cookies/JS), so Browser Integrity Check, Security Level (IP reputation)
# challenges, and Super Bot Fight Mode can challenge/deny them at the edge —
# even with a valid device key. Our docs explicitly position manual API keys
# for "CI, scripting, or headless environments", so this traffic must be
# supported from any IP, not just residential ones.
#
# Cloudflare's canonical fix for legitimate machine-to-machine clients is a
# WAF custom rule with the `skip` action in the http_request_firewall_custom
# phase (which runs BEFORE Super Bot Fight Mode / the http_request_sbfm phase).
# See https://developers.cloudflare.com/bots/get-started/super-bot-fight-mode/
# and https://developers.cloudflare.com/waf/custom-rules/skip/.
#
# Scope is by auth TYPE, not auth presence: this covers the machine-to-machine
# / API-key (`shogo_sk_*`) surface — the endpoints the codebase itself treats
# as key-authenticated and session-exempt (see `PUBLIC_PREFIXES` in
# apps/api/src/middleware/auth.ts and middleware/api-auth-gate.ts). These
# carry programmatic traffic authenticated by an `x-api-key` / `Authorization:
# Bearer shogo_sk_*` key at the origin (apps/api resolveApiKey) and rate-limited
# there, so bot/IP challenges add false positives with no security benefit:
#   - /api/instances/*            worker heartbeat + tunnel WebSocket
#   - /api/api-keys/validate      key validation (shogo login --api-key)
#   - /api/api-keys/heartbeat     key heartbeat
#   - /api/cli/login/*            device-code login
#   - /api/ai/*                   AI proxy (agent-runtime, CI)
#   - /v1/*, /api/v1/*            public OpenAI-compatible API (docs: CI/scripting)
#   - /api/tools/*                key-authenticated tool passthrough
# plus the dedicated `api.shogo.ai` M2M host.
#
# Deliberately EXCLUDED so they keep full bot protection (highest-value bot
# targets — credential stuffing, signup/billing fraud): /api/auth/*,
# /api/billing/*, /api/admin/*, /api/me, /api/onboarding/*. Dual-mode paths
# that accept BOTH a session cookie and an API key (/api/chat/*, /api/voice/*,
# /api/projects/*) are also excluded here; if programmatic clients get blocked
# there, gate a skip on the presence of a `shogo_sk_*` key header rather than
# opening the path for browser traffic too. We also do NOT skip Cloudflare
# rate-limiting (http_ratelimit) so edge abuse protection stays intact, and the
# browser-facing studio UI is untouched.
#
# This is IP/ASN-agnostic — it fixes every headless client, not a single IP —
# and matches on path (all CLI versions), while newer workers also send a
# `User-Agent: shogo-cli/<version>` for observability (packages/shogo-worker).
#
# NOTE (SHO-173): Cloudflare allows exactly ONE zone ruleset per phase, so this
# resource is the zone's whole `http_request_firewall_custom` container — every
# WAF custom rule goes in this `rules` block, in evaluation order. A second
# `cloudflare_ruleset` on the same phase would fight this one for the same slot
# and silently drop rules from whichever state applied last. (It also has to
# live here rather than in production-global: that env still has a local
# backend and is not in terraform.yml's dispatchable environments, so nothing
# there is applied by CI.)
resource "cloudflare_ruleset" "worker_m2m_bot_skip" {
  zone_id     = var.cloudflare_zone_id
  name        = "Worker M2M API bot-mitigation exception"
  description = "Skip bot/IP challenges for authenticated shogo M2M / API-key endpoints (issue #783)"
  kind        = "zone"
  phase       = "http_request_firewall_custom"

  # SHO-757 — /api/admin* is only reachable from the allow-listed IPs. First in
  # evaluation order, and absent altogether until both a mode and an allow-list
  # are configured (`admin_block_mode` / `admin_allowed_ips`): an empty list must
  # never block every admin request, and a zone without the Enterprise `log`
  # action can go straight to `block`. See docs/runbooks/terraform.md.
  dynamic "rules" {
    for_each = local.admin_block_enabled ? [1] : []
    content {
      ref         = "block_admin_from_unlisted_ips"
      description = "Block /api/admin* on Studio/API hosts from IPs outside the admin allow-list (SHO-757)"
      expression  = local.admin_block_expression
      action      = local.admin_block_action
      enabled     = true

      logging {
        enabled = true
      }
    }
  }

  # Retired preview host scheme, dropped at the edge (SHO-173).
  #
  # Previews are served from `{projectId}.preview.shogo.ai` by the preview_router
  # Worker; the old per-preview `preview--{id}.shogo.ai` A records are gone
  # (lib/cloudflare-dns.ts keeps the helper, but nothing calls it), and a
  # published subdomain cannot contain `--` (apps/api/src/routes/publish.ts), so
  # no live host under the zone can legitimately start with `preview--`.
  #
  # On 2026-10-22 a distributed scanner sent 13k-41k req/min at random
  # `preview--<uuid>.shogo.ai` hosts. Every one was a 404 at Kourier, but the
  # volume crash-looped the single prod-US gateway pod and the region 502'd for
  # ~10 minutes (same pattern 10-21, 10-18). Blocking the scheme at the edge
  # drops the flood before it costs an origin request at all.
  rules {
    ref         = "block_retired_preview_hosts"
    description = "Block the retired preview--<id>.shogo.ai host scheme (scanner flood, SHO-173)"
    expression  = "starts_with(http.host, \"preview--\")"
    action      = "block"
    enabled     = true

    logging {
      enabled = true
    }
  }

  rules {
    ref         = "skip_bot_mitigation_m2m_api"
    description = "Skip SBFM + managed WAF + BIC/UA/security-level challenges for shogo_sk_-authenticated API paths"
    expression  = "(http.host in {\"studio.shogo.ai\" \"api.shogo.ai\" \"eu.studio.shogo.ai\" \"tunnel.shogo.ai\" \"eu.tunnel.shogo.ai\"}) and (starts_with(http.request.uri.path, \"/api/instances/\") or http.request.uri.path eq \"/api/api-keys/validate\" or http.request.uri.path eq \"/api/api-keys/heartbeat\" or starts_with(http.request.uri.path, \"/api/cli/login/\") or starts_with(http.request.uri.path, \"/api/ai/\") or starts_with(http.request.uri.path, \"/api/v1/\") or starts_with(http.request.uri.path, \"/v1/\") or starts_with(http.request.uri.path, \"/api/tools/\") or starts_with(http.request.uri.path, \"/api/internal/metal/\"))"
    action      = "skip"
    enabled     = true

    action_parameters {
      phases   = ["http_request_sbfm", "http_request_firewall_managed"]
      products = ["bic", "securityLevel", "uablock"]
    }

    logging {
      enabled = true
    }
  }
}

# =============================================================================
# Cloudflare-only origin auth — stamp `x-shogo-origin-auth` (SHO-757)
# =============================================================================
# The load balancers accept web traffic only from Cloudflare ranges, but those
# ranges are shared: anyone can put their own zone in front of our origin IP
# with our `Host` header and reach the origin with our WAF, bot rules and rate
# limits out of the picture. Every request through our zone therefore carries a
# secret header the Studio/API origin requires (`SHOGO_ORIGIN_AUTH_SECRET`,
# checked in apps/api/src/lib/origin-auth.ts and apps/mobile/nginx.conf).
#
# `operation = "set"` overwrites any client-supplied value, so a request cannot
# forge the header or keep a value of its own. Deliberately a different header
# and secret from `x-shogo-edge-auth` / `edge_proxy_secret`: that one proves a
# request came through the preview/published-app Worker and unlocks the user-app
# proxy paths on a Studio host.
#
# Only created once the secret exists — an empty value would stamp an empty
# header and prove nothing.
resource "cloudflare_ruleset" "origin_auth_header" {
  count = var.origin_auth_secret != null && var.origin_auth_secret != "" ? 1 : 0

  zone_id = var.cloudflare_zone_id
  name    = "Studio/API origin auth header (SHO-757)"
  kind    = "zone"
  phase   = "http_request_late_transform"

  rules {
    ref         = "stamp_origin_auth_header"
    description = "Stamp x-shogo-origin-auth on every request through the zone (overwrites any client value)"
    expression  = "true"
    action      = "rewrite"
    enabled     = true

    action_parameters {
      headers {
        name      = "x-shogo-origin-auth"
        operation = "set"
        value     = var.origin_auth_secret
      }
    }
  }
}

output "worker_m2m_bot_skip_ruleset_id" {
  description = "Zone ruleset id for the worker M2M bot-mitigation exception (issue #783)."
  value       = cloudflare_ruleset.worker_m2m_bot_skip.id
}

output "install_url" { value = module.install_shogo_ai.install_url }
output "releases_url" { value = module.install_shogo_ai.releases_url }

# Wire this into EVERY region's api ksvc as CF_PREVIEW_REGIONS_KV_NAMESPACE_ID
# (via the custom-domains-config secret) so each region records the location of
# the previews it hosts.
output "preview_regions_kv_namespace_id" {
  description = "Workers KV namespace id for the preview region map."
  value       = module.preview_router.preview_regions_kv_namespace_id
}
output "preview_router_worker_name" { value = module.preview_router.worker_name }
output "preview_router_anchors" { value = module.preview_router.anchor_hostnames }
output "preview_wildcard_hostname" { value = module.preview_router.preview_wildcard_hostname }
output "preview_certificate_pack_id" { value = module.preview_router.certificate_pack_id }
