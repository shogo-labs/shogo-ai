# =============================================================================
# edge-global — variables
# =============================================================================

variable "cloudflare_api_token" {
  type      = string
  sensitive = true
}

variable "cloudflare_zone_id" {
  description = "Cloudflare zone ID for shogo.ai"
  type        = string
}

variable "cloudflare_account_id" {
  description = "Cloudflare account ID"
  type        = string
}

variable "github_token" {
  description = "Optional fine-grained GitHub token (repo:contents:read) wired into the releases.shogo.ai resolver Worker. Without it the Worker uses the 60/hr anonymous GitHub API quota; with it the quota jumps to 5000/hr."
  type        = string
  default     = null
  sensitive   = true
}

# -----------------------------------------------------------------------------
# Preview-router region anchors — each region's Kourier LoadBalancer IP.
# -----------------------------------------------------------------------------
# Stable per-region OCI LB IPs (same values the production-global tunnel A
# records use). Defaulted here so the standard terraform.yml CI apply, which
# only passes the cloudflare_* vars to edge-global, needs no extra inputs.
# Override via TF_VAR_* if a region's LB IP ever changes.
variable "us_lb_ip" {
  description = "US (us-ashburn-1) Kourier LoadBalancer IP"
  type        = string
  default     = "152.70.192.220"
}

variable "eu_lb_ip" {
  description = "EU (eu-frankfurt-1) Kourier LoadBalancer IP"
  type        = string
  default     = "79.76.126.115"
}

variable "edge_proxy_secret" {
  description = "Shared secret the preview-router Worker sends to the API as `x-shogo-edge-auth` on every request it forwards to the preview render proxies. The API reads the same value as SHOGO_EDGE_PROXY_SECRET and refuses those routes without it. Set it on both sides in the same rollout (Worker first, then the API secret). Empty sends no header, and the API enforces nothing until its own copy is set."
  type        = string
  default     = null
  sensitive   = true
}

variable "origin_auth_secret" {
  description = "Shared secret our Cloudflare zone stamps on every request as `x-shogo-origin-auth` (SHO-757); the API and Studio nginx require it on Studio/API hosts, reading the same value as SHOGO_ORIGIN_AUTH_SECRET. Empty/absent creates no transform rule and enforces nothing. Use hex/base64 without quotes, `$` or whitespace — it is rendered into the Studio nginx config."
  type        = string
  default     = null
  sensitive   = true
}

variable "admin_allowed_ips" {
  description = "IPs/CIDRs allowed to reach /api/admin* on the Studio/API hosts (SHO-757). Empty keeps the WAF block rule out of the ruleset entirely. Sensitive so the values never appear in plan output on this public repo."
  type        = list(string)
  default     = []
  sensitive   = true

  validation {
    condition     = alltrue([for ip in var.admin_allowed_ips : can(regex("^[0-9a-fA-F:.]+(/[0-9]{1,3})?$", ip))])
    error_message = "admin_allowed_ips entries must be plain IP addresses or CIDRs (e.g. 203.0.113.7 or 203.0.113.0/24)."
  }
}

variable "admin_block_mode" {
  description = "What the /api/admin* WAF rule does for a non-allow-listed IP: `off` (no rule), `log` (Enterprise zones only — Cloudflare's custom-rule log action), or `block`. Needs admin_allowed_ips to be non-empty."
  type        = string
  default     = "off"

  validation {
    condition     = contains(["off", "log", "block"], var.admin_block_mode)
    error_message = "admin_block_mode must be one of: off, log, block."
  }
}
