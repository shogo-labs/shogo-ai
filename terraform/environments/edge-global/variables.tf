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

variable "admin_allowed_ips" {
  description = "IPs / CIDRs allowed to reach /api/admin* on the Studio/API hosts (SHO-757). Supplied as a JSON list through TF_VAR_admin_allowed_ips from the ADMIN_ALLOWED_IPS GitHub secret. Empty (the default) DISABLES the WAF rule rather than blocking every admin request."
  type        = list(string)
  default     = []
  sensitive   = true
}

variable "admin_block_action" {
  description = "Action for the /api/admin* IP rule (SHO-757): `log` to report first, then `block`. Read from vars.ADMIN_BLOCK_ACTION in terraform-plan.yml so the flip needs no code change."
  type        = string
  default     = "log"

  validation {
    condition     = contains(["log", "block"], var.admin_block_action)
    error_message = "admin_block_action must be \"log\" or \"block\"."
  }
}
