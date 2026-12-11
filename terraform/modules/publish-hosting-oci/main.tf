# =============================================================================
# Publish Hosting Module — OCI Object Storage + Cloudflare
# =============================================================================
# Serves published static apps at *.shogo.one using:
# - OCI Object Storage for static content
# - Cloudflare CDN for edge caching and SSL
# - Cloudflare Worker for subdomain-to-path routing
#
# Replaces: S3 + CloudFront + CloudFront Function
# =============================================================================

terraform {
  required_providers {
    oci = {
      source  = "oracle/oci"
      version = "~> 8.0"
    }
    cloudflare = {
      source  = "cloudflare/cloudflare"
      version = "~> 4.0"
    }
  }
}

variable "compartment_id" {
  description = "OCI compartment OCID"
  type        = string
}

variable "environment" {
  description = "Environment name (staging, production)"
  type        = string
}

variable "publish_domain" {
  description = "Base domain for published apps (e.g. shogo.one)"
  type        = string
  default     = "shogo.one"
}

variable "cloudflare_zone_id" {
  description = "DEPRECATED: this module looks up the publish zone by name via `data.cloudflare_zone.publish`, so this variable is unused. It is NOT the publish zone: every caller passes the repo-level `CLOUDFLARE_ZONE_ID`, which is the `shogo.ai` zone (the preview-router route lives there), while the publish zone is `shogo.one`. Using it here would move the `*.shogo.one` wildcard record and the published-apps Worker route into the wrong zone. Kept for backwards-compat with the production envs' module call signature; remove next time those envs get touched."
  type        = string
  default     = null
}

variable "object_storage_namespace" {
  description = "OCI Object Storage namespace (tenancy-wide, e.g. `idin4oltblww`). Pass `module.object_storage.namespace`. Required so the PAR's `namespace` comes from a value the caller already holds instead of a lookup inside this module: a deferred lookup turns `namespace` into \"(known after apply)\", which force-replaces the live PAR that the Worker's static origin embeds. Empty is rejected by the PAR's precondition."
  type        = string
  default     = ""
}

variable "published_apps_bucket" {
  description = "Name of the `shogo-published-apps-<env>` bucket the PAR grants read access to. Pass `module.object_storage.published_apps_bucket`. This input is the ONLY ordering dependency on `module.object_storage` — it replaces the module-level `depends_on` that used to defer every data source in this module (and therefore force-replaced the wildcard record, Worker routes and PAR whenever object storage had any pending change)."
  type        = string
  default     = null
}

variable "publish_zone" {
  description = "Cloudflare zone name that hosts `publish_domain`. Defaults to `publish_domain`. Set explicitly when `publish_domain` is a subdomain of the actual CF zone (e.g. `publish_domain = staging.shogo.one`, `publish_zone = shogo.one`). The zone is then looked up by name via `data.cloudflare_zone.publish` and used as the zone_id on both the worker_route and the wildcard A record."
  type        = string
  default     = null
}

variable "cloudflare_account_id" {
  description = "Cloudflare account ID (for Workers)"
  type        = string
}

variable "enable_custom_domains" {
  description = "Turn on Cloudflare for SaaS (bring-your-own custom hostnames). Defaults to false. When true, the module creates the KV map, fallback origin, fallback DNS record and a `*/*` worker route IN `custom_domains_zone` (NOT the publish zone). These are zone-level singletons, so exactly one environment may own a given zone — see `custom_domains_zone`."
  type        = bool
  default     = false
}

variable "custom_domains_zone" {
  description = "Cloudflare zone NAME that hosts bring-your-own custom hostnames (Cloudflare for SaaS). MUST be distinct from the shared publish zone when multiple environments share it: the SaaS fallback origin and the `*/*` worker route are per-zone singletons, so e.g. staging (`*.staging.shogo.one`) and production (`*.shogo.one`) — which share the `shogo.one` publish zone — each need their own dedicated custom-domains zone. Defaults to null, which falls back to the publish zone (only safe for the single env that solely owns that zone). Ignored unless `enable_custom_domains`."
  type        = string
  default     = null
}

variable "custom_domain_fallback_hostname" {
  description = "Cloudflare for SaaS fallback-origin hostname that bring-your-own custom domains CNAME at. Defaults to `cname.<custom_domains_zone>`. Must resolve within `custom_domains_zone`."
  type        = string
  default     = null
}

# Server-backed published apps are always on: the `SERVER_BACKED` Workers KV map
# and its worker binding are created unconditionally (an empty KV map is free),
# and the API auto-detects which apps need a backend at publish time. The only
# input is `kourier_origin` — the Knative ingress the Worker proxies `/api/*`
# to. When it's unset the Worker can't proxy (no origin), so server-backed apps
# fall back to static serving until the ingress host is configured.
variable "custom_domains_kourier_origin" {
  description = "Origin URL whose HOSTNAME the subdomain-router Worker uses as the `resolveOverride` target for Knative-backed apps reached on a CUSTOM domain. Must be an orange-clouded record in `custom_domains_zone` whose origin is the Kourier ingress LB: the Worker runs in that zone for custom hostnames, and resolveOverride only works within one zone, so `kourier_origin` (publish zone) cannot be used there. Kourier routes the request through a DomainMapping for the custom hostname. Null leaves Knative-backed custom domains unproxied."
  type        = string
  default     = null
}

variable "kourier_origin" {
  description = "Origin URL whose HOSTNAME the subdomain-router Worker uses as a `resolveOverride` target for server-backed `/api/*` traffic. The hostname must be an ORANGE-CLOUDED (proxied) record in the publish zone whose origin is the cluster's Knative (Kourier) ingress LB serving the `{subdomain}.shogo.one` DomainMappings. The Worker keeps the published host in the request URL (so Cloudflare sends `Host: {subdomain}.{publish_domain}`, which the DomainMapping routes to `published-{projectId}`) and only overrides DNS resolution to this host — Cloudflare ignores a manually-set Host header, and resolveOverride requires both hosts to be proxied in the same zone. The scheme is ignored (the Worker reuses the inbound request scheme). Leave null to disable server-backed proxying even when the KV map exists."
  type        = string
  default     = null
}

# The DEFAULT Kourier above only knows ONE cluster. A Knative app's ksvc and
# DomainMappings live in its workspace's home region, so the API stamps the
# region into the KV value (`knative:eu`) and the Worker resolves that code
# here. Keys are the short region codes from `REGION_CODE_BY_ID`
# (apps/api/src/lib/region.ts). A code missing from the map — including the
# bare `knative` every pre-SHO-588 entry still holds — falls back to
# `kourier_origin` / `custom_domains_kourier_origin`, so an un-swept app keeps
# exactly today's behaviour instead of going dark.
variable "kourier_origins" {
  description = "Per-region Kourier origins for region-stamped server-backed apps (`knative:<code>`): map of short region code (`us` | `eu` | `staging`) → origin URL, same shape/constraints as `kourier_origin`. Bound as the JSON binding KOURIER_ORIGINS. Leave empty when the cluster is single-region: every app then uses `kourier_origin`."
  type        = map(string)
  default     = {}
}

variable "custom_domains_kourier_origins" {
  description = "Per-region Kourier origins in the `custom_domains_zone` for region-stamped Knative apps reached on a custom domain: map of short region code → origin URL, same shape/constraints as `custom_domains_kourier_origin`. Bound as the JSON binding CUSTOM_DOMAINS_KOURIER_ORIGINS."
  type        = map(string)
  default     = {}
}

variable "project_bucket_origin" {
  description = "Read-only origin for project buckets (SHO-491): the `access_uri` base of the pre-authenticated request the object-storage module creates for `shogo-project-buckets-<env>`. The subdomain-router Worker serves `cdn.<publish_domain>/<projectId>/<key>` from it, reading ONLY `p/<projectId>/public/<key>` — a private object is unreachable through the CDN. Empty disables the CDN route (it answers 404), which is the correct state for an env that has not provisioned the bucket yet."
  type        = string
  default     = ""
}

variable "api_published_origin" {
  description = "Public base URL of the Shogo API used by the subdomain-router Worker to serve METAL-backed server-backed published apps. When a subdomain's SERVER_BACKED KV value is `metal`, the Worker proxies `/api/*` (and the wake probe) to `$${api_published_origin}/api/published/{subdomain}/...` instead of to the Knative ingress (`kourier_origin`). The API then resolves the project's `published:{id}` microVM placement and forwards to the box over the mesh — Workers can't fetch a raw IP:port (error 1003), so the API (a real hostname) is the hop. Must be a proxied hostname CF can fetch (e.g. https://api.shogo.ai). Leave null to disable metal-backed publishing at the edge (falls back to static serving)."
  type        = string
  default     = null
}

variable "site_auth_secret" {
  description = "HMAC signing secret used by the subdomain-router Worker to mint/verify the password-gate cookie (shogo_site_auth) for password-protected published sites. Bound to the Worker as SITE_AUTH_SECRET. Leave null/empty to disable the password gate even when the SITE_AUTH KV map has entries (the Worker guards on `env.SITE_AUTH_SECRET`). Use a long random value; rotating it invalidates all outstanding visitor sessions."
  type        = string
  default     = null
  sensitive   = true
}

variable "edge_proxy_secret" {
  description = "Shared secret the subdomain-router Worker sends to the Shogo API as `x-shogo-edge-auth` on every request it forwards to a METAL-backed published app's `/api/*`. Bound to the Worker as EDGE_PROXY_SECRET; the API reads the same value as SHOGO_EDGE_PROXY_SECRET. Leave null/empty to send no header (the API enforces nothing until its own copy is configured). Apply this module before rolling out the API image so both sides land together. Use a long random value."
  type        = string
  default     = null
  sensitive   = true
}

variable "oci_region" {
  description = "OCI region (e.g. us-ashburn-1)"
  type        = string
}

variable "tags" {
  description = "Freeform tags"
  type        = map(string)
  default     = {}
}

# -----------------------------------------------------------------------------
# Data Sources
# -----------------------------------------------------------------------------
# NOTE: there is deliberately NO `data.oci_objectstorage_namespace` here. The
# namespace is a tenancy-wide constant the caller already has as
# `module.object_storage.namespace`; looking it up here made the PAR's
# `namespace` argument flip to "(known after apply)" whenever this module sat
# behind a module-level depends_on with a pending change, force-replacing a live
# PAR that the Worker's static origin embeds (every published site 404s until
# the new PAR + Worker propagate). See var.object_storage_namespace.

# Look up the publish zone by name. The token used for tf needs `Zone:Read`
# on this zone in addition to `Workers Routes:Edit` and `Zone DNS:Edit`.
# Sourcing by name keeps callers from having to thread a second zone-id
# variable through every env.
#
# NOTE: this lookup is intentional and must NOT be replaced with
# `var.cloudflare_zone_id` — that variable carries the `shogo.ai` zone (where
# the preview-router Worker route lives), while the publish zone is
# `shogo.one`. It also stays readable at plan time now that the module-level
# `depends_on = [module.object_storage]` is gone: only a module-level
# depends_on defers data sources, and this lookup's config depends on nothing
# but `var.publish_zone`.
#
# When `publish_domain` is itself a CF zone (e.g. `shogo.one`), the default
# null `publish_zone` falls through to `publish_domain`. When `publish_domain`
# is a subdomain (e.g. `staging.shogo.one`), set `publish_zone = "shogo.one"`
# so the lookup resolves and the wildcard A record + worker_route still land
# in the correct zone.
data "cloudflare_zone" "publish" {
  name = coalesce(var.publish_zone, var.publish_domain)
}

# -----------------------------------------------------------------------------
# OCI Object Storage Bucket (already created by object-storage module,
# but we reference it here for the PAR)
# -----------------------------------------------------------------------------

# Pre-authenticated request for Cloudflare to access the bucket.
# This creates a read-only URL that doesn't require OCI credentials.
#
# `access_type = "AnyObjectRead"` lets the Worker GET any key it knows;
# `bucket_listing_action = "Deny"` prevents enumeration of the bucket
# contents via that same PAR. Together they're equivalent to the old
# `AnyObjectReadWithoutList` (which was not a real OCI API value and
# fails provider validation — see commit history).
resource "oci_objectstorage_preauthrequest" "published_apps" {
  namespace             = var.object_storage_namespace
  bucket                = coalesce(var.published_apps_bucket, "shogo-published-apps-${var.environment}")
  name                  = "cloudflare-cdn-access"
  access_type           = "AnyObjectRead"
  bucket_listing_action = "Deny"
  time_expires          = timeadd(timestamp(), "8760h") # 1 year

  lifecycle {
    # Fail loudly instead of creating a PAR with an empty namespace when a
    # caller forgets the input. A precondition runs only for existing
    # instances, so a gated-off module (count = 0) is unaffected.
    precondition {
      condition     = var.object_storage_namespace != ""
      error_message = "object_storage_namespace must be set (pass module.object_storage.namespace); the PAR cannot be created without it."
    }

    precondition {
      condition     = var.published_apps_bucket != null
      error_message = "published_apps_bucket must be set (pass module.object_storage.published_apps_bucket). Without it the PAR has no dependency edge on the bucket, so terraform can create the PAR before OCI has propagated the bucket and the PAR API 404s."
    }

    # Create the replacement PAR before destroying the old one. A PAR can be
    # force-replaced for reasons outside a real config change (e.g. the
    # PAR's `namespace` resolving to "known after apply" because this module
    # sat behind a module-level depends_on with a pending change). The Worker's
    # static origin (`local.par_base_url`) embeds this PAR's `access_uri`, so a
    # destroy-before-create replacement would leave the live Worker pointing at
    # a deleted PAR — 404ing static assets for EVERY published app until the new
    # PAR + Worker update propagate. create_before_destroy keeps a valid PAR
    # referenced at all times.
    create_before_destroy = true

    # `bucket_listing_action` is set correctly on create (verified via the
    # OCI CLI) but the provider's Read implementation never populates it
    # back into state, so every subsequent plan sees `null -> "Deny"` and
    # flags it as a force-new replacement. Ignoring it pins state to
    # whatever was set on the original create.
    # `time_expires` is set to `timestamp() + 1y` which would also drift
    # every plan.
    ignore_changes = [time_expires, bucket_listing_action]
  }
}

locals {
  # The PAR gives us a base URL that Cloudflare Worker can use as origin
  par_base_url = "https://objectstorage.${var.oci_region}.oraclecloud.com${oci_objectstorage_preauthrequest.published_apps.access_uri}"

  # Cloudflare for SaaS lives in its OWN zone, distinct from the publish zone.
  # The SaaS primitives below (fallback origin + the `*/*` worker route that
  # catches custom-hostname traffic) are zone-level SINGLETONS. The publish
  # zone (`shogo.one`) is shared — staging owns `*.staging.shogo.one` and
  # production owns `*.shogo.one` against the same zone — so putting a `*/*`
  # route or fallback origin there would collide across environments and one
  # env's Worker would intercept the other's traffic. Each env that enables
  # custom domains therefore points `custom_domains_zone` at a dedicated zone
  # (falling back to the publish zone only for an env that solely owns it).
  custom_domains_zone_name = var.enable_custom_domains ? coalesce(
    var.custom_domains_zone,
    var.publish_zone,
    var.publish_domain,
  ) : null

  # Fallback-origin hostname that bring-your-own custom domains CNAME at
  # (Cloudflare for SaaS). Defaults to `cname.<custom_domains_zone>`. The API
  # surfaces this to users as the CNAME target (CUSTOM_DOMAIN_FALLBACK_ORIGIN),
  # so keep them in sync.
  custom_domain_fallback_hostname = var.enable_custom_domains ? coalesce(
    var.custom_domain_fallback_hostname,
    "cname.${local.custom_domains_zone_name}",
  ) : null

  # Relative record name for the fallback origin within the custom-domains
  # zone. The default fallback hostname is `cname.<zone>`, so this resolves to
  # `cname`; trimsuffix keeps it correct if the hostname is overridden to a
  # deeper label under the same zone.
  fallback_record_name = var.enable_custom_domains ? trimsuffix(
    local.custom_domain_fallback_hostname,
    ".${local.custom_domains_zone_name}",
  ) : null
}

# The dedicated Cloudflare zone that hosts bring-your-own custom hostnames.
# See the locals note above for why this is kept separate from the publish
# zone. Only looked up when custom domains are enabled. The tf token needs
# `Zone:Read` + `SSL and Certificates:Edit` + `Workers Routes:Edit` here.
data "cloudflare_zone" "custom_domains" {
  count = var.enable_custom_domains ? 1 : 0
  name  = local.custom_domains_zone_name

  lifecycle {
    # Hard stop against the shared-zone footgun: enabling custom domains
    # without an explicit dedicated zone would fall back to the publish zone
    # (`shogo.one`) and put a `*/*` route + fallback origin on a zone shared
    # with other environments. Force the operator to name a dedicated zone.
    # NOTE: `coalesce` (see local.custom_domains_zone_name) skips empty strings
    # AND nulls, so an empty `custom_domains_zone` (e.g. an unset GH var passed
    # as "" by the Terraform CI workflow) would silently fall through to the
    # publish zone. Reject empty explicitly, and reject the resolved publish
    # zone (publish_zone, else publish_domain) — not just publish_domain — so a
    # subdomain env (staging owns `staging.shogo.one` on the shared `shogo.one`
    # zone) can't point custom domains at the shared zone either.
    precondition {
      condition = (
        var.custom_domains_zone != null &&
        trimspace(var.custom_domains_zone) != "" &&
        var.custom_domains_zone != var.publish_domain &&
        var.custom_domains_zone != coalesce(var.publish_zone, var.publish_domain)
      )
      error_message = "enable_custom_domains=true requires custom_domains_zone to be set to a DEDICATED Cloudflare zone: non-empty and distinct from BOTH publish_domain and the publish zone (publish_zone, else publish_domain). The SaaS fallback origin + `*/*` worker route are per-zone singletons and the publish zone is shared across environments. See docs/custom-domains.md."
    }
  }
}

# -----------------------------------------------------------------------------
# Workers KV — custom-domain routing map
# -----------------------------------------------------------------------------
# Maps a bring-your-own hostname (e.g. `app.acme.com`) to the published
# subdomain prefix it should serve from Object Storage. Written by the API
# (apps/api/src/lib/cloudflare-custom-hostnames.ts) once a custom hostname's
# cert goes active, read by the subdomain-router Worker below. The namespace
# id is exported so the api ksvc env can be wired to it.
resource "cloudflare_workers_kv_namespace" "custom_domains" {
  count      = var.enable_custom_domains ? 1 : 0
  account_id = var.cloudflare_account_id
  title      = "shogo-custom-domains-${var.environment}"
}

# -----------------------------------------------------------------------------
# Workers KV — server-backed publish map
# -----------------------------------------------------------------------------
# Maps a published subdomain (e.g. `august-29th-celebration-portal`) to a flag
# marking it as SERVER-BACKED. Written by the API (apps/api/src/routes/
# publish.ts) when it publishes an app whose backend (server.tsx) must run in
# production, deleted on unpublish / static republish. Read by the
# subdomain-router Worker below to decide whether to proxy `/api/*` to the
# Knative ingress (`kourier_origin`) instead of serving it from Object Storage.
resource "cloudflare_workers_kv_namespace" "server_backed" {
  account_id = var.cloudflare_account_id
  title      = "shogo-server-backed-${var.environment}"
}

# -----------------------------------------------------------------------------
# Workers KV — published-site password gate (SITE_AUTH)
# -----------------------------------------------------------------------------
# Maps a published subdomain to the SHA-256 hash (hex) of
# `${subdomain}:${password}`. Written by the API (apps/api/src/lib/
# cloudflare-site-auth-kv.ts) when a project is published/updated with
# accessLevel == `password`, deleted when the access level changes away from
# `password` or on unpublish. Read by the subdomain-router Worker below to
# gate every request for that subdomain behind a shared-password prompt (the
# raw password is never stored). The namespace id is exported so the api ksvc
# env can be wired to it (CF_SITE_AUTH_KV_NAMESPACE_ID).
resource "cloudflare_workers_kv_namespace" "site_auth" {
  account_id = var.cloudflare_account_id
  title      = "shogo-site-auth-${var.environment}"
}

# -----------------------------------------------------------------------------
# Cloudflare Worker — Subdomain Router
# Routes *.shogo.one requests to the correct path in Object Storage.
# Equivalent to the CloudFront Function in the AWS module.
# -----------------------------------------------------------------------------
resource "cloudflare_worker_script" "subdomain_router" {
  account_id = var.cloudflare_account_id
  name       = "shogo-subdomain-router-${var.environment}"
  # `module = true` switches the Worker runtime to ES Modules syntax
  # (the `export default { fetch(...) }` form below). Without it, the
  # Worker runtime treats the content as a legacy service-worker script
  # and rejects the file with "Uncaught SyntaxError: Unexpected token
  # 'export'" at deploy time.
  module = true

  # Bind the custom-domain KV map so the Worker can resolve a bring-your-own
  # hostname to its published subdomain prefix. Only present when custom
  # domains are enabled; the Worker guards on `env.CUSTOM_DOMAINS` so the
  # script content is identical whether or not the binding exists.
  dynamic "kv_namespace_binding" {
    for_each = var.enable_custom_domains ? [1] : []
    content {
      name         = "CUSTOM_DOMAINS"
      namespace_id = cloudflare_workers_kv_namespace.custom_domains[0].id
    }
  }

  # Bind the server-backed publish map so the Worker can tell which subdomains
  # run a backend. Always bound; the Worker still guards on the per-subdomain
  # flag + `env.KOURIER_ORIGIN`, so an empty map / unset origin is a no-op.
  kv_namespace_binding {
    name         = "SERVER_BACKED"
    namespace_id = cloudflare_workers_kv_namespace.server_backed.id
  }

  # Bind the password-gate map so the Worker can tell which subdomains require a
  # shared-password prompt. Always bound; the Worker still guards on the
  # per-subdomain hash + `env.SITE_AUTH_SECRET`, so an empty map / unset secret
  # is a no-op (sites serve publicly).
  kv_namespace_binding {
    name         = "SITE_AUTH"
    namespace_id = cloudflare_workers_kv_namespace.site_auth.id
  }

  # HMAC secret for signing/verifying the password-gate cookie. Only bound when
  # configured; the Worker guards on `env.SITE_AUTH_SECRET` presence so the
  # gate is disabled (fails open to public) when unset.
  dynamic "secret_text_binding" {
    for_each = var.site_auth_secret != null && var.site_auth_secret != "" ? [1] : []
    content {
      name = "SITE_AUTH_SECRET"
      text = var.site_auth_secret
    }
  }

  # The Knative ingress origin for server-backed `/api/*`. Only bound when
  # configured; the Worker guards on `env.KOURIER_ORIGIN` presence.
  dynamic "plain_text_binding" {
    for_each = var.custom_domains_kourier_origin != null && var.custom_domains_kourier_origin != "" ? [1] : []
    content {
      name = "CUSTOM_DOMAINS_KOURIER_ORIGIN"
      text = var.custom_domains_kourier_origin
    }
  }

  dynamic "plain_text_binding" {
    for_each = var.kourier_origin != null && var.kourier_origin != "" ? [1] : []
    content {
      name = "KOURIER_ORIGIN"
      text = var.kourier_origin
    }
  }

  # Per-region Kourier maps (SHO-588). Bound as JSON text the Worker parses: a
  # region-stamped `knative:<code>` picks its own cluster's Kourier from here,
  # and a code that isn't present falls back to KOURIER_ORIGIN above.
  dynamic "plain_text_binding" {
    for_each = length(var.kourier_origins) > 0 ? [1] : []
    content {
      name = "KOURIER_ORIGINS"
      text = jsonencode(var.kourier_origins)
    }
  }

  dynamic "plain_text_binding" {
    for_each = length(var.custom_domains_kourier_origins) > 0 ? [1] : []
    content {
      name = "CUSTOM_DOMAINS_KOURIER_ORIGINS"
      text = jsonencode(var.custom_domains_kourier_origins)
    }
  }

  # The Shogo API origin for METAL-backed server-backed `/api/*`. Only bound
  # when configured; the Worker guards on `env.API_PUBLISHED_ORIGIN` presence
  # and only uses it when a subdomain's SERVER_BACKED value is `metal`.
  dynamic "plain_text_binding" {
    for_each = var.api_published_origin != null && var.api_published_origin != "" ? [1] : []
    content {
      name = "API_PUBLISHED_ORIGIN"
      text = var.api_published_origin
    }
  }

  # Project-bucket CDN origin (SHO-491). Only bound when the object-storage
  # module created the bucket + PAR for this env; the Worker guards on its
  # presence so the script content is identical everywhere.
  dynamic "plain_text_binding" {
    for_each = var.project_bucket_origin != "" ? [1] : []
    content {
      name = "PROJECT_BUCKET_ORIGIN"
      text = var.project_bucket_origin
    }
  }

  # Secret the API accepts on the published `/api/*` proxy. Always stripped from
  # the client's request first, so a visitor cannot forge it.
  dynamic "secret_text_binding" {
    for_each = var.edge_proxy_secret != null && var.edge_proxy_secret != "" ? [1] : []
    content {
      name = "EDGE_PROXY_SECRET"
      text = var.edge_proxy_secret
    }
  }
  # The OCI PAR `access_uri` returned by the provider ends in `/o/`
  # (verified via OCI CLI on the live PAR; matches OCI docs). The
  # original implementation built `originUrl = par_base_url + path`
  # where `path` was `/${subdomain}/index.html`, producing
  # `…/o//credits-usage-dashboard/index.html` — a literal double
  # slash. OCI then parses the object name as everything after `/o/`,
  # i.e. `/credits-usage-dashboard/index.html` (with leading slash),
  # which does not match the actual stored key
  # `credits-usage-dashboard/index.html`. Result: 100% of requests
  # 404'd and the SPA fallback (also broken the same way) returned
  # the OCI ObjectNotFound JSON wrapped in HTTP 200, masking the
  # failure as a "successful but bogus" response. Fix here:
  #   1. Trim trailing slashes from the PAR base before concatenating.
  #   2. Always normalise the request path to start with exactly one `/`.
  #   3. If the SPA fallback itself 404s, return the upstream status
  #      instead of pretending it was 200, so debugging surfaces the
  #      real problem next time.
  content = <<-JS
    const ORIGIN_BASE = '${local.par_base_url}'.replace(/\/+$/, '');

    function buildOriginUrl(subdomain, requestPath) {
      const path = requestPath === '' || requestPath.charAt(0) !== '/' ? '/' + requestPath : requestPath;
      // A folder URL is served by the `index.html` OBJECT inside it: Object
      // Storage has no directory index, so `/library/` used to fetch the object
      // `library/` (which does not exist) and 404 (SHO-707 §B). `/` and `''`
      // already resolved to `index.html`; every other folder now does too.
      const objectPath = path.charAt(path.length - 1) === '/' ? path + 'index.html' : path;
      return ORIGIN_BASE + '/' + subdomain + objectPath;
    }

    // `/library` (no trailing slash, no file extension) is a folder: the object
    // that answers it is `/library/index.html`. Cloudflare Pages redirects such a
    // URL to `/library/` so relative links and canonical URLs keep working; we do
    // the same (308 keeps the method and the query string).
    function isFolderRequestPath(p) {
      if (p === '/' || p.charAt(p.length - 1) === '/') return false;
      const lastSegment = p.slice(p.lastIndexOf('/') + 1);
      return lastSegment.indexOf('.') === -1;
    }

    const PUBLISH_DOMAIN = '${var.publish_domain}';

    // Apps published under the platform domain serve from their first DNS
    // label (`myapp.shogo.one` -> `myapp`). Returns null for anything else
    // (a bring-your-own custom domain), which we then resolve via KV.
    function platformSubdomain(hostname) {
      if (hostname === PUBLISH_DOMAIN || hostname.endsWith('.' + PUBLISH_DOMAIN)) {
        return hostname.split('.')[0];
      }
      return null;
    }

    // A custom-domain KV entry. New writes are JSON
    // { "s": "<publishedSubdomain>", "c": "<canonicalHostname>" }; `c` is the
    // primary hostname of an apex/www pair (a visitor on the non-canonical
    // host is 308-redirected to it). Legacy entries are a bare subdomain
    // string with no canonical (no redirect) — kept for backward compat.
    function parseCustomDomain(raw) {
      if (!raw) return null;
      if (raw.charAt(0) === '{') {
        try {
          const o = JSON.parse(raw);
          if (o && o.s) return { subdomain: o.s, canonical: o.c || null };
        } catch (e) {}
        return null;
      }
      return { subdomain: raw, canonical: null };
    }

    // Path prefixes that must hit the project's live backend (server.tsx)
    // for SERVER-BACKED published apps, rather than Object Storage. Anything
    // not matched here keeps serving as a static asset (with SPA fallback).
    // A site that declares its own routes (`routes:<subdomain>`) replaces this
    // list for the paths it names; see isServerPath below.
    const DYNAMIC_PREFIXES = ['/api/'];
    function isDynamicPath(p) {
      return DYNAMIC_PREFIXES.some(function (pre) {
        return p === pre.slice(0, -1) || p.indexOf(pre) === 0;
      });
    }

    // A `custom`-stack project runs its OWN server beside the static build and
    // declares the paths that reach it. The API writes them on a server-backed
    // publish as `routes:<subdomain>` = { routes: ["/signin", "/share/*", …],
    // notFound: "/404.html" } and clears the key with the flag, so:
    //   - no key  → the fixed `['/api/']` above, i.e. every existing site is
    //                routed exactly as before;
    //   - a key   → exactly those paths reach the backend and nothing else.
    // One extra KV get, and only for a subdomain already flagged server-backed.
    async function publishedRoutes(env, subdomain) {
      if (!env.SERVER_BACKED) return null;
      let raw = null;
      try { raw = await env.SERVER_BACKED.get('routes:' + subdomain); } catch (e) { return null; }
      if (!raw) return null;
      try {
        const o = JSON.parse(raw);
        const routes = (o && Array.isArray(o.routes) ? o.routes : []).filter(function (r) {
          return typeof r === 'string' && r.charAt(0) === '/';
        });
        if (routes.length === 0) return null;
        const notFound = o && typeof o.notFound === 'string' && o.notFound.charAt(0) === '/' ? o.notFound : null;
        return { routes: routes, notFound: notFound };
      } catch (e) {
        return null;
      }
    }

    // Paths the runtime answers itself (mirrors RESERVED_RUNTIME_PREFIXES in
    // packages/agent-runtime/src/static-build.ts): the control plane must never
    // be reachable through a published site's subdomain, even when the site
    // declares `/*`.
    const RESERVED_RUNTIME_PREFIXES = ['/agent', '/diagnostics'];
    function isReservedRuntimePath(p) {
      return RESERVED_RUNTIME_PREFIXES.some(function (pre) {
        return p === pre || p.indexOf(pre + '/') === 0;
      });
    }

    // Does this path belong to the site's own server? Mirrors the runtime's
    // matchServerRoute: an exact path, or a `/prefix/*` that matches the prefix
    // itself and anything below it.
    function isServerPath(p, declared) {
      if (isReservedRuntimePath(p)) return false;
      if (!declared) return isDynamicPath(p);
      for (let i = 0; i < declared.routes.length; i++) {
        const route = declared.routes[i];
        if (route.slice(-2) === '/*') {
          const base = route.slice(0, -2);
          if (p === base || p.indexOf(base + '/') === 0) return true;
        } else if (p === route || p === route + '/') {
          return true;
        }
      }
      return false;
    }

    // -----------------------------------------------------------------------
    // Password gate (accessLevel == 'password').
    //
    // A subdomain with an entry in the SITE_AUTH KV namespace is served only
    // after the visitor proves knowledge of a shared password. The KV value is
    // sha256hex(subdomain + ':' + password) (matches apps/api/src/lib/
    // cloudflare-site-auth-kv.ts). On success we set an HttpOnly cookie whose
    // value is <expMs>.<hmacHex(SITE_AUTH_SECRET, subdomain + '|' + expMs)>, so
    // the edge can re-validate without another KV/DB round trip. This is a soft
    // shared-secret gate, not per-user authentication. NOTE: this HEREDOC is
    // processed by Terraform, so the JS deliberately avoids JS template-literal
    // interpolation and uses string concatenation throughout.
    // -----------------------------------------------------------------------
    const SITE_AUTH_COOKIE = 'shogo_site_auth';
    const SITE_AUTH_TTL_MS = 7 * 24 * 60 * 60 * 1000;
    const SITE_AUTH_ACTION = '/__shogo_auth';
    const SITE_AUTH_ENCODER = new TextEncoder();

    function siteAuthToHex(buf) {
      const bytes = new Uint8Array(buf);
      let out = '';
      for (let i = 0; i < bytes.length; i++) {
        out += bytes[i].toString(16).padStart(2, '0');
      }
      return out;
    }

    async function siteAuthSha256Hex(str) {
      const digest = await crypto.subtle.digest('SHA-256', SITE_AUTH_ENCODER.encode(str));
      return siteAuthToHex(digest);
    }

    async function siteAuthHmacHex(secret, message) {
      const key = await crypto.subtle.importKey(
        'raw', SITE_AUTH_ENCODER.encode(secret),
        { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']
      );
      const sig = await crypto.subtle.sign('HMAC', key, SITE_AUTH_ENCODER.encode(message));
      return siteAuthToHex(sig);
    }

    // Length-checked, branch-light string compare (avoids early-exit timing
    // leaks on the hash/HMAC comparison).
    function siteAuthSafeEqual(a, b) {
      if (typeof a !== 'string' || typeof b !== 'string') return false;
      if (a.length !== b.length) return false;
      let diff = 0;
      for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
      return diff === 0;
    }

    function siteAuthGetCookie(request, name) {
      const header = request.headers.get('Cookie') || '';
      const parts = header.split(';');
      for (let i = 0; i < parts.length; i++) {
        const p = parts[i].trim();
        const eq = p.indexOf('=');
        if (eq > -1 && p.slice(0, eq) === name) return p.slice(eq + 1);
      }
      return null;
    }

    async function siteAuthVerifyCookie(secret, subdomain, value) {
      if (!value) return false;
      const dot = value.indexOf('.');
      if (dot < 0) return false;
      const expMs = value.slice(0, dot);
      const sig = value.slice(dot + 1);
      const expNum = parseInt(expMs, 10);
      if (!expNum || expNum < Date.now()) return false;
      const expected = await siteAuthHmacHex(secret, subdomain + '|' + expMs);
      return siteAuthSafeEqual(sig, expected);
    }

    function siteAuthEscapeHtml(s) {
      return String(s)
        .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
    }

    // Only allow same-origin absolute paths as the post-unlock redirect target
    // (blocks open-redirects via `//evil.com` or absolute URLs).
    function siteAuthSafeNext(raw) {
      if (!raw || raw.charAt(0) !== '/' || raw.charAt(1) === '/') return '/';
      return raw;
    }

    function siteAuthLoginHtml(error, next) {
      const msg = error ? '<p class="err">' + siteAuthEscapeHtml(error) + '</p>' : '';
      return '<!doctype html><html lang="en"><head><meta charset="utf-8">'
        + '<meta name="viewport" content="width=device-width, initial-scale=1">'
        + '<title>Password required</title><style>'
        + 'body{margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;'
        + 'font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif;background:#0b0b0f;color:#e7e7ea}'
        + '.card{width:100%;max-width:340px;padding:32px;background:#16161c;border:1px solid #26262e;border-radius:14px;box-sizing:border-box}'
        + 'h1{font-size:18px;margin:0 0 6px}p{font-size:13px;color:#9a9aa5;margin:0 0 18px}'
        + 'p.err{color:#ff6b6b;margin:0 0 12px}'
        + 'input{width:100%;padding:11px 12px;font-size:14px;border-radius:9px;border:1px solid #33333d;'
        + 'background:#0e0e13;color:#fff;box-sizing:border-box;margin-bottom:12px}'
        + 'button{width:100%;padding:11px;font-size:14px;font-weight:600;border:0;border-radius:9px;'
        + 'background:#6d5cff;color:#fff;cursor:pointer}button:hover{background:#5b4bf0}'
        + '</style></head><body><form class="card" method="POST" action="' + SITE_AUTH_ACTION + '">'
        + '<h1>This site is password protected</h1>'
        + '<p>Enter the password to continue.</p>'
        + msg
        + '<input type="password" name="password" placeholder="Password" autofocus required>'
        + '<input type="hidden" name="next" value="' + siteAuthEscapeHtml(next) + '">'
        + '<button type="submit">Unlock</button>'
        + '</form></body></html>';
    }

    function siteAuthLoginResponse(error, next) {
      return new Response(siteAuthLoginHtml(error, next), {
        status: 401,
        headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' },
      });
    }

    // Returns a Response when the request should be intercepted (login page,
    // failed/successful auth submission), or null when the visitor is already
    // authenticated and the request should proceed to normal serving.
    async function siteAuthGate(request, env, url, subdomain) {
      if (!env.SITE_AUTH || !env.SITE_AUTH_SECRET) return null;
      const pwHash = await env.SITE_AUTH.get(subdomain);
      if (!pwHash) return null;
      const secret = env.SITE_AUTH_SECRET;

      if (request.method === 'POST' && url.pathname === SITE_AUTH_ACTION) {
        let form = null;
        try { form = await request.formData(); } catch (e) { form = null; }
        const submitted = form ? (form.get('password') || '') : '';
        const next = siteAuthSafeNext(form ? (form.get('next') || '/') : '/');
        const ok = submitted
          ? siteAuthSafeEqual(await siteAuthSha256Hex(subdomain + ':' + submitted), pwHash)
          : false;
        if (!ok) return siteAuthLoginResponse('Incorrect password. Try again.', next);
        const expMs = Date.now() + SITE_AUTH_TTL_MS;
        const cookieVal = expMs + '.' + (await siteAuthHmacHex(secret, subdomain + '|' + expMs));
        const headers = new Headers();
        headers.set('Location', next);
        headers.set('Cache-Control', 'no-store');
        headers.append(
          'Set-Cookie',
          SITE_AUTH_COOKIE + '=' + cookieVal + '; Path=/; Max-Age='
            + Math.floor(SITE_AUTH_TTL_MS / 1000) + '; HttpOnly; Secure; SameSite=Lax'
        );
        return new Response(null, { status: 303, headers: headers });
      }

      const cookie = siteAuthGetCookie(request, SITE_AUTH_COOKIE);
      if (await siteAuthVerifyCookie(secret, subdomain, cookie)) return null;
      return siteAuthLoginResponse('', siteAuthSafeNext(url.pathname + url.search));
    }

    // -----------------------------------------------------------------------
    // Refused-wallet pause (SHO-670).
    //
    // A published site whose owner's wallet refuses the hosting charge keeps no
    // warm pod immediately and, once the unpaid stretch outlives the grace
    // period, stops serving its app altogether. The API writes
    // `paused:<subdomain>` = `billing` into this same SERVER_BACKED namespace:
    // Knative traffic arrives through this Worker and static files come from the
    // bucket behind it, so the Worker is the only hop that can replace the whole
    // site — document, assets and `/api/*` alike.
    //
    // Checked before the password gate and before any static or `/api/*` serving,
    // for a platform subdomain and for a custom hostname alike: a custom hostname
    // is resolved to its subdomain before this runs, so one key covers both.
    // -----------------------------------------------------------------------
    const PAUSED_PREFIX = 'paused:';
    // Long enough not to hammer anything, short enough that a topped-up wallet
    // shows the site on the next reload.
    const PAUSED_RETRY_AFTER_SECONDS = 300;

    function sitePausedHtml(reason) {
      const detail = reason === 'billing'
        ? "This site is paused because the owner's Shogo billing needs attention."
        : 'This site is paused.';
      return '<!doctype html><html lang="en"><head><meta charset="utf-8">'
        + '<meta name="viewport" content="width=device-width, initial-scale=1">'
        + '<title>Site paused</title><style>'
        + 'body{margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;'
        + 'font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif;background:#0b0b0f;color:#e7e7ea}'
        + '.card{width:100%;max-width:420px;padding:32px;background:#16161c;border:1px solid #26262e;border-radius:14px;box-sizing:border-box}'
        + 'h1{font-size:18px;margin:0 0 10px}p{font-size:14px;line-height:1.55;color:#9a9aa5;margin:0 0 8px}'
        + 'p.small{font-size:12px;margin:18px 0 0}'
        + '</style></head><body><div class="card">'
        + '<h1>This site is paused</h1>'
        + '<p>' + detail + '</p>'
        + '<p>It comes back automatically as soon as billing is resolved.</p>'
        + '<p class="small">Hosted by Shogo.</p>'
        + '</div></body></html>';
    }

    function isApiPath(pathname) {
      return pathname === '/api' || pathname.indexOf('/api/') === 0;
    }

    // Returns a 503 Response (HTML for pages, JSON for `/api/*`) when the site is
    // paused, or null when it should be served normally.
    async function pausedGate(request, env, url, subdomain) {
      if (!env.SERVER_BACKED) return null;
      let reason = null;
      try { reason = (await env.SERVER_BACKED.get(PAUSED_PREFIX + subdomain)) || null; } catch (e) { return null; }
      if (!reason) return null;
      const value = String(reason).trim() || 'billing';
      const headers = {
        'Cache-Control': 'no-store',
        'Retry-After': String(PAUSED_RETRY_AFTER_SECONDS),
      };
      if (isApiPath(url.pathname)) {
        headers['Content-Type'] = 'application/json; charset=utf-8';
        return new Response(JSON.stringify({ error: 'site_paused', reason: value }), {
          status: 503,
          headers: headers,
        });
      }
      headers['Content-Type'] = 'text/html; charset=utf-8';
      return new Response(sitePausedHtml(value), { status: 503, headers: headers });
    }

    // -----------------------------------------------------------------------
    // Wake-on-visit (server-backed apps).
    //
    // Server-backed published apps scale to zero when idle. The static shell
    // loads from Object Storage even while the pod is asleep, so its first
    // client-side /api/* call hits a cold backend whose cold start can exceed
    // the edge timeout — the visitor just sees an error. For server-backed
    // subdomains we instead detect a cold backend on the document request and
    // serve a small loading page that polls /__shogo/wake until the pod answers
    // /ready, then reloads. The probe itself routes through the Knative
    // activator, which scales the pod up from zero. Static apps never sleep
    // (served from the edge) so this path is skipped for them.
    // -----------------------------------------------------------------------
    const WAKE_PATHS = ['/__shogo/wake', '/__shogo/ready'];

    // Resolve a subdomain's SERVER_BACKED value to `{ backend, region }`:
    //   - `metal` / `metal:<code>` → the Shogo API published endpoint (the code
    //     is ignored; metal apps are routed by the API, not by a cluster).
    //   - `knative` / `knative:<code>` → Kourier. `<code>` is the home region
    //     of the cluster that owns the ksvc (`us` | `eu`), so the request goes
    //     to the Kourier that actually has the DomainMapping (SHO-588). A bare
    //     `knative` (every pre-stamp entry) means "the default Kourier".
    //   - any other truthy value (the pre-cutover `1`) → metal when
    //     API_PUBLISHED_ORIGIN is bound, else Kourier. Those sites' Knative
    //     services are pinned to a runtime image that is no longer cached on
    //     the nodes, so their cold start outlasts the edge timeout.
    //   - empty/absent → null (static app).
    async function serverBackedFlag(env, subdomain) {
      if (!env.SERVER_BACKED) return null;
      let raw = null;
      try { raw = (await env.SERVER_BACKED.get(subdomain)) || null; } catch (e) { return null; }
      if (!raw) return null;
      const val = String(raw).trim().toLowerCase();
      const colon = val.indexOf(':');
      const base = colon === -1 ? val : val.slice(0, colon);
      const region = colon === -1 ? null : (val.slice(colon + 1).trim() || null);
      if (base === 'metal') return { backend: 'metal', region: null };
      if (base === 'knative') return { backend: 'knative', region };
      return { backend: env.API_PUBLISHED_ORIGIN ? 'metal' : 'knative', region: null };
    }

    async function isServerBacked(env, subdomain) {
      return !!(await serverBackedFlag(env, subdomain));
    }

    // Requests forwarded to the Shogo API's published proxy carry the shared
    // edge secret. A copy the visitor sent is always dropped first, so it cannot
    // be forged.
    var EDGE_PROXY_HEADER = 'x-shogo-edge-auth';
    function applyApiHeaders(env, headers) {
      headers.delete(EDGE_PROXY_HEADER);
      if (env.EDGE_PROXY_SECRET) headers.set(EDGE_PROXY_HEADER, env.EDGE_PROXY_SECRET);
      return headers;
    }
    function apiHeaders(env, incoming) {
      return applyApiHeaders(env, new Headers(incoming || {}));
    }

    // Probe a server-backed app's readiness, waking it if asleep. Backend-aware:
    //   - metal   → GET $${API_PUBLISHED_ORIGIN}/api/published/{subdomain}/wake,
    //               which resolves/resumes the project's microVM and reports
    //               { ready }. API_PUBLISHED_ORIGIN is a real hostname CF can
    //               fetch (a metal box is a raw IP:port the Worker can't reach).
    //   - knative → probe published-{id}/ready via the Kourier ingress (keep the
    //               published host in the URL so the DomainMapping resolves,
    //               only override DNS to Kourier).
    // Same-zone subrequests skip this Worker, so there is no self-loop. A short
    // timeout keeps the loading page polling rather than holding one request open.
    //
    // customHost: the request came in on a custom domain, so this Worker runs in
    // the Cloudflare-for-SaaS zone. resolveOverride only works within one zone,
    // so the publish-zone Kourier record is unusable from here (522), and the
    // platform host can't be used either (its zone runs this same script, which
    // Cloudflare does not re-invoke, so the fetch lands on the 192.0.2.1
    // placeholder). Keep the custom host in the URL and override DNS to a
    // Kourier record in the SaaS zone; Kourier routes it through a DomainMapping
    // for the custom hostname (created by the API).
    //
    // region: the home region a `knative:<code>` value stamped. Each region has
    // its own Kourier (the ksvc + DomainMapping only exist there), so pick that
    // region's origin from the map; an un-stamped value or a code the map does
    // not know uses the single default origin, which is exactly the pre-SHO-588
    // behaviour for every entry that has not been swept yet.
    function kourierHostsFor(env, customHost) {
      var raw = customHost ? env.CUSTOM_DOMAINS_KOURIER_ORIGINS : env.KOURIER_ORIGINS;
      if (!raw) return {};
      try {
        var parsed = JSON.parse(raw);
        return parsed && typeof parsed === 'object' ? parsed : {};
      } catch (e) {
        return {};
      }
    }

    function kourierHostFor(env, region, customHost) {
      var fallback = customHost ? env.CUSTOM_DOMAINS_KOURIER_ORIGIN : env.KOURIER_ORIGIN;
      var picked = fallback;
      if (region) {
        var map = kourierHostsFor(env, customHost);
        if (map[region]) picked = map[region];
      }
      return (picked || '').replace(/^https?:\/\//, '').replace(/\/.*$/, '');
    }

    async function probePublishedReady(env, subdomain, url, timeoutMs, flag, customHost) {
      const ctrl = new AbortController();
      const timer = setTimeout(function () { ctrl.abort(); }, timeoutMs);
      try {
        if (flag.backend === 'metal') {
          const API = (env.API_PUBLISHED_ORIGIN || '').replace(/\/+$/, '');
          if (!API) return false;
          const wakeUrl = API + '/api/published/' + subdomain + '/wake';
          const resp = await fetch(wakeUrl, {
            signal: ctrl.signal,
            headers: apiHeaders(env, { 'User-Agent': 'Cloudflare-Worker-Wake' }),
          });
          if (!resp.ok) return false;
          const body = await resp.json().catch(function () { return { ready: false }; });
          return !!(body && body.ready);
        }
        const kourierHost = kourierHostFor(env, flag.region, customHost);
        if (!kourierHost) return false;
        const publishedHost = customHost || (subdomain + '.' + PUBLISH_DOMAIN);
        const probeUrl = url.protocol + '//' + publishedHost + '/ready';
        const resp = await fetch(probeUrl, {
          cf: { resolveOverride: kourierHost },
          signal: ctrl.signal,
          headers: { 'User-Agent': 'Cloudflare-Worker-Wake' },
        });
        return resp.ok;
      } catch (e) {
        return false;
      } finally {
        clearTimeout(timer);
      }
    }

    function wakeJsonResponse(ready) {
      return new Response(JSON.stringify({ ready: !!ready }), {
        status: 200,
        headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' },
      });
    }

    // A top-level HTML navigation (not an asset, /api/* call, or control path).
    function isDocumentRequest(request, url) {
      if (request.method !== 'GET') return false;
      const accept = request.headers.get('Accept') || '';
      if (accept.indexOf('text/html') === -1) return false;
      const p = url.pathname;
      if (p === '/api' || p.indexOf('/api/') === 0) return false;
      if (p.indexOf('/__shogo/') === 0) return false;
      const last = p.split('/').pop() || '';
      const dot = last.lastIndexOf('.');
      if (dot > -1) {
        const ext = last.slice(dot + 1).toLowerCase();
        if (ext && ext !== 'html' && ext !== 'htm') return false;
      }
      return true;
    }

    function shogoLoadingHtml(label) {
      const safe = siteAuthEscapeHtml(label || 'your app');
      return '<!doctype html><html lang="en"><head><meta charset="utf-8">'
        + '<meta name="viewport" content="width=device-width, initial-scale=1">'
        + '<title>Waking up</title><style>'
        + 'body{margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;'
        + 'font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif;background:#0b0b0f;color:#e7e7ea}'
        + '.card{width:100%;max-width:360px;padding:40px 32px;text-align:center;box-sizing:border-box}'
        + '.spin{width:38px;height:38px;margin:0 auto 22px;border:3px solid #2a2a33;border-top-color:#6d5cff;'
        + 'border-radius:50%;animation:s 0.9s linear infinite}'
        + '@keyframes s{to{transform:rotate(360deg)}}'
        + 'h1{font-size:17px;margin:0 0 8px;font-weight:600}'
        + 'p{font-size:13px;color:#9a9aa5;margin:0;line-height:1.5}'
        + '.host{margin-top:14px;font-size:11px;color:#6f6f7a;font-family:ui-monospace,monospace}'
        + '</style></head><body><div class="card">'
        + '<div class="spin"></div>'
        + '<h1>Waking things up</h1>'
        + '<p>This app went to sleep after sitting idle. It is starting back up &mdash; this usually takes a few seconds.</p>'
        + '<div class="host">' + safe + '</div>'
        + '</div>'
        + '<script>(function(){function poll(){'
        + 'fetch("/__shogo/wake",{cache:"no-store"})'
        + '.then(function(r){return r.ok?r.json():{ready:false};})'
        + '.then(function(d){if(d&&d.ready){location.reload();return;}setTimeout(poll,2000);})'
        + '.catch(function(){setTimeout(poll,2500);});}'
        + 'setTimeout(poll,800);})();</script>'
        + '</body></html>';
    }

    function shogoLoadingResponse(label) {
      return new Response(shogoLoadingHtml(label), {
        status: 200,
        headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' },
      });
    }

    // ------------------------------------------------------------------
    // Project buckets (SHO-491): `cdn.<publish domain>/<projectId>/<key>`
    //
    // A project's PUBLIC objects are served from its bucket through this
    // origin. The key is always rebuilt as `p/<projectId>/public/<key>`: a
    // private object is unreachable here even though the read-only PAR covers
    // the whole bucket, because this function refuses to build its path.
    //
    // Mirrors `cdnObjectKey` in apps/api/src/lib/project-bucket-cdn.ts (this
    // Worker is deployed by Terraform and cannot import application code —
    // keep the two in step; the API-side unit test is the executable spec).
    // ------------------------------------------------------------------
    const PROJECT_BUCKET_ORIGIN = '${var.project_bucket_origin}'.replace(/\/+$/, '');

    function cdnObjectKey(pathname) {
      var trimmed = pathname.replace(/^\/+/, '');
      if (!trimmed) return null;
      var slash = trimmed.indexOf('/');
      if (slash <= 0) return null;
      var projectId = trimmed.slice(0, slash);
      var rest = trimmed.slice(slash + 1);
      if (!rest) return null;
      // Ids are opaque and never contain a dot or a slash; refuse anything that
      // could walk up a path or name another segment of the namespace.
      if (!/^[A-Za-z0-9_-]{1,64}$/.test(projectId)) return null;
      var segments = rest.split('/');
      for (var i = 0; i < segments.length; i++) {
        var segment = segments[i];
        if (!segment || segment === '.' || segment === '..') return null;
      }
      return 'p/' + projectId + '/public/' + rest;
    }

    // Content-addressed keys are immutable, so they can be cached hard; a
    // caller that keeps writing the same key gets a short max-age instead.
    function cdnCacheControl(key) {
      var name = key.slice(key.lastIndexOf('/') + 1);
      var immutable = /^[0-9a-f]{16}(-|\.|$)/.test(name) || /^[0-9a-f]{64}(\.|$)/.test(name);
      return immutable ? 'public, max-age=31536000, immutable' : 'public, max-age=300';
    }

    async function serveProjectBucket(request, env, url) {
      if (!PROJECT_BUCKET_ORIGIN) {
        return new Response('Not found', { status: 404 });
      }
      if (request.method !== 'GET' && request.method !== 'HEAD') {
        return new Response('Method not allowed', {
          status: 405,
          headers: { Allow: 'GET, HEAD', 'Access-Control-Allow-Origin': '*' },
        });
      }
      var key = cdnObjectKey(url.pathname);
      if (!key) {
        return new Response('Not found', { status: 404, headers: { 'Access-Control-Allow-Origin': '*' } });
      }

      var headers = new Headers();
      var range = request.headers.get('Range');
      if (range) headers.set('Range', range);

      var upstream = await fetch(PROJECT_BUCKET_ORIGIN + '/' + key, {
        method: request.method,
        headers: headers,
        cf: { cacheEverything: true, cacheKey: PROJECT_BUCKET_ORIGIN + '/' + key },
      });
      if (upstream.status === 404) {
        return new Response('Not found', { status: 404, headers: { 'Access-Control-Allow-Origin': '*' } });
      }

      var out = new Headers(upstream.headers);
      out.set('Cache-Control', upstream.status === 206 ? 'no-transform' : cdnCacheControl(key));
      out.set('Access-Control-Allow-Origin', '*');
      out.set('Access-Control-Allow-Methods', 'GET, HEAD, OPTIONS');
      out.set('Access-Control-Expose-Headers', 'Content-Length, Content-Range, ETag');
      out.set('X-Content-Type-Options', 'nosniff');
      out.delete('Set-Cookie');
      return new Response(request.method === 'HEAD' ? null : upstream.body, {
        status: upstream.status,
        headers: out,
      });
    }

    export default {
      async fetch(request, env) {
        const url = new URL(request.url);
        // Strip an optional leading `www.` so `www.<app>.shogo.one`
        // serves the same app as `<app>.shogo.one`. NOTE: this only
        // fixes *routing* — the edge still needs a TLS cert that covers
        // the `www.<app>` hostname. Universal SSL's `*.shogo.one`
        // wildcard is one label deep, so `www.<app>.shogo.one` requires
        // a separately-provisioned cert (advanced cert at
        // `*.<app>.shogo.one`, or Total TLS over a proxied `www.<app>`
        // DNS record). Without that cert the TLS handshake fails before
        // this Worker ever runs.
        const rawHost = url.hostname;
        const hostname = rawHost.replace(/^www\./, '');

        // Project buckets (SHO-491). `cdn.<publish domain>` is the CDN origin
        // in front of every project's bucket, so it is dispatched BEFORE the
        // published-app routing (a bare `cdn` label would otherwise be looked
        // up as a published subdomain).
        if (hostname === 'cdn.' + PUBLISH_DOMAIN) {
          return serveProjectBucket(request, env, url);
        }
        if (request.method === 'OPTIONS') {
          // CORS preflight for a bucket object fetched from another origin.
          return new Response(null, {
            status: 204,
            headers: {
              'Access-Control-Allow-Origin': '*',
              'Access-Control-Allow-Methods': 'GET, HEAD, OPTIONS',
              'Access-Control-Allow-Headers': 'Range, Content-Type',
              'Access-Control-Max-Age': '86400',
            },
          });
        }

        // Platform subdomain first; otherwise treat the host as a custom
        // domain and look up its published prefix in the KV map the API
        // writes when the hostname's cert goes active. Custom domains are
        // registered verbatim (a user may add `www.acme.com`), so try the
        // exact host first, then the www-stripped form. Unknown hosts 404
        // rather than guessing a (wrong) prefix from the first label.
        let subdomain = platformSubdomain(hostname);
        const customHost = subdomain ? null : rawHost;
        let canonical = null;
        if (!subdomain && env.CUSTOM_DOMAINS) {
          let entry = parseCustomDomain(await env.CUSTOM_DOMAINS.get(rawHost));
          if (!entry && rawHost !== hostname) {
            entry = parseCustomDomain(await env.CUSTOM_DOMAINS.get(hostname));
          }
          if (entry) {
            subdomain = entry.subdomain;
            canonical = entry.canonical;
          }
        }
        if (!subdomain) {
          return new Response('Not found: no published app for ' + rawHost, { status: 404 });
        }

        // Canonical (apex<->www) redirect: if this custom domain belongs to a
        // pair and the visitor is on the non-primary host, 308 them to the
        // primary, preserving path + query. Same content, one canonical URL
        // (keeps SEO/auth origins consistent — see custom-domains docs).
        if (canonical && rawHost !== canonical) {
          return Response.redirect(
            'https://' + canonical + url.pathname + url.search,
            308,
          );
        }

        // Refused-wallet pause (SHO-670): a site whose hosting charge the owner's
        // wallet refuses serves the paused page instead of the app, before the
        // password gate and before any static or `/api/*` serving.
        const paused = await pausedGate(request, env, url, subdomain);
        if (paused) return paused;

        // Password gate: when this subdomain is password-protected, require a
        // valid signed cookie before serving ANY path (static OR server-backed
        // /api/*). Runs before the SERVER_BACKED proxy so the backend is gated
        // too. No-op (returns null) for public sites or when the gate is
        // unconfigured (fails open to public).
        const gated = await siteAuthGate(request, env, url, subdomain);
        if (gated) return gated;

        // Resolve the server-backed flag once ({ backend, region } | null) and
        // reuse it across wake, /api/* proxy, and the cold-navigation check.
        const flag = await serverBackedFlag(env, subdomain);
        const isMetal = !!flag && flag.backend === 'metal';
        // The site's OWN declared routes, if it has any (see publishedRoutes).
        const declared = flag ? await publishedRoutes(env, subdomain) : null;

        // Wake control endpoint, polled by the loading page below. For
        // server-backed apps this wakes the backend (metal: API /wake; knative:
        // published-{id}/ready via the activator of the app's own region) and
        // reports readiness; static apps are always "ready" (served from the
        // edge).
        if (WAKE_PATHS.indexOf(url.pathname) !== -1) {
          if (!flag) return wakeJsonResponse(true);
          return wakeJsonResponse(await probePublishedReady(env, subdomain, url, 5000, flag, customHost));
        }

        // SERVER-BACKED apps: proxy dynamic `/api/*` to the project's running
        // server.tsx instead of Object Storage. Two backends:
        //   - metal   → the Shogo API published endpoint
        //     ($${API_PUBLISHED_ORIGIN}/api/published/{subdomain}/api/...), which
        //     resolves the microVM placement and forwards over the mesh. A metal
        //     box is a raw IP:port the Worker can't fetch (error 1003), so the
        //     API (a real hostname) is the hop.
        //   - knative → the Kourier ingress: keep the published host in the URL
        //     so the `{subdomain}.PUBLISH_DOMAIN` DomainMapping routes to
        //     published-{id}, and resolveOverride DNS to Kourier.
        // Static assets keep serving from OCI below. Falls through to static when
        // the app isn't server-backed, the origin is unconfigured, or the path
        // isn't dynamic.
        if (flag && isServerPath(url.pathname, declared)) {
          if (isMetal) {
            const API = (env.API_PUBLISHED_ORIGIN || '').replace(/\/+$/, '');
            if (API) {
              const backendUrl = API + '/api/published/' + subdomain + url.pathname + url.search;
              const backendReq = new Request(backendUrl, request);
              // Drop any copy the visitor sent, then stamp this Worker's own.
              applyApiHeaders(env, backendReq.headers);
              // The host the VISITOR used, not always the platform subdomain: a
              // site on a custom domain signs users in through its own origin, so
              // stamping `<sub>.shogo.one` bounced them off the domain they came
              // from (SHO-707 §B). The Knative branch below already does this.
              backendReq.headers.set('X-Forwarded-Host', customHost || (subdomain + '.' + PUBLISH_DOMAIN));
              backendReq.headers.set('X-Forwarded-Proto', 'https');
              return fetch(backendReq);
            }
          } else {
            // Knative: keep the host the visitor used (the publish-zone name or
            // their custom domain — its DomainMapping resolves off that) and
            // override DNS to the Kourier of the cluster the app lives in.
            const kourierHost = kourierHostFor(env, flag.region, customHost);
            if (kourierHost) {
              const requestHost = customHost || (subdomain + '.' + PUBLISH_DOMAIN);
              const backendUrl = url.protocol + '//' + requestHost + url.pathname + url.search;
              const backendReq = new Request(backendUrl, request);
              backendReq.headers.set('X-Forwarded-Host', requestHost);
              backendReq.headers.set('X-Forwarded-Proto', 'https');
              return fetch(backendReq, { cf: { resolveOverride: kourierHost } });
            }
          }
        }

        // Server-backed app + top-level navigation: if the backend is asleep,
        // serve a loading page that wakes it instead of the static shell (whose
        // /api/* calls would fail against a scaled-to-zero / suspended backend).
        // The probe nudges the backend so it is already starting while the
        // visitor waits. Skipped for static apps (no backend to wake).
        if (flag && isDocumentRequest(request, url)) {
          const ready = await probePublishedReady(env, subdomain, url, 3000, flag, customHost);
          if (!ready) return shogoLoadingResponse(subdomain + '.' + PUBLISH_DOMAIN);
        }

        const originUrl = buildOriginUrl(subdomain, url.pathname);
        const response = await fetch(originUrl, {
          headers: { 'User-Agent': 'Cloudflare-Worker' },
        });

        if (
          (response.status === 404 || response.status === 403) &&
          isDocumentRequest(request, url) &&
          !isServerPath(url.pathname, declared)
        ) {
          // `/library` with no trailing slash: if the folder's index exists, send
          // the visitor to `/library/` (what Cloudflare Pages does), so the same
          // site keeps one canonical URL per page and this Worker keeps serving
          // the same bytes it would for `/library/` (SHO-707 §B).
          if (isFolderRequestPath(url.pathname)) {
            const folderProbe = await fetch(buildOriginUrl(subdomain, url.pathname + '/'), {
              headers: { 'User-Agent': 'Cloudflare-Worker' },
            });
            await folderProbe.body?.cancel();
            if (folderProbe.ok) {
              return new Response(null, {
                status: 308,
                headers: { Location: url.pathname + '/' + url.search },
              });
            }
          }
          // A site whose build ships its own 404 page answers a real miss with
          // that page and a 404 status. That is what a static build (Astro,
          // Eleventy) means by "not found"; the SPA index would claim every URL
          // exists.
          if (declared && declared.notFound) {
            const page = await fetch(buildOriginUrl(subdomain, declared.notFound), {
              headers: { 'User-Agent': 'Cloudflare-Worker' },
            });
            if (page.ok) {
              return new Response(page.body, { status: 404, headers: page.headers });
            }
          }
          // SPA client-side routing fallback.
          const fallbackUrl = buildOriginUrl(subdomain, '/');
          const fallback = await fetch(fallbackUrl);
          // Surface fallback failures honestly (don't pretend 200
          // when the index.html itself is missing — that's how the
          // 2026-05-26 publish bug stayed undiagnosed for hours).
          if (!fallback.ok) {
            return new Response(fallback.body, {
              status: fallback.status,
              headers: fallback.headers,
            });
          }
          return new Response(fallback.body, {
            status: 200,
            headers: fallback.headers,
          });
        }

        return response;
      }
    };
  JS
}

# Route *.shogo.one traffic through the Worker
resource "cloudflare_worker_route" "published_apps" {
  zone_id     = data.cloudflare_zone.publish.id
  pattern     = "*.${var.publish_domain}/*"
  script_name = cloudflare_worker_script.subdomain_router.name

  lifecycle {
    # A replaced route means every published site is unrouted until the new
    # route propagates. Fail the plan instead of being one apply away from an
    # outage. (In-place script updates are unaffected.)
    prevent_destroy = true
  }
}

# -----------------------------------------------------------------------------
# Cloudflare for SaaS — bring-your-own custom domains (DEDICATED zone)
# -----------------------------------------------------------------------------
# Everything below lives in `custom_domains_zone`, NOT the publish zone, and is
# created only when `enable_custom_domains` is set. Customer domains (e.g.
# app.acme.com) CNAME at the fallback origin. Like the publish wildcard it
# points at a documentation IP because the Worker intercepts before any origin
# fetch.
resource "cloudflare_record" "custom_domain_fallback" {
  count           = var.enable_custom_domains ? 1 : 0
  zone_id         = data.cloudflare_zone.custom_domains[0].id
  name            = local.fallback_record_name
  content         = "192.0.2.1"
  type            = "A"
  proxied         = true
  allow_overwrite = true

  lifecycle {
    # This record is the CNAME target every bring-your-own domain points at.
    # Replacing it breaks custom-hostname routing and re-triggers cert
    # validation for every customer domain.
    prevent_destroy = true
  }
}

# Designate the record above as the Cloudflare for SaaS fallback origin: all
# custom-hostname traffic enters the custom-domains zone and is routed per this
# origin. Each customer hostname is registered as a custom_hostname by the API
# (cloudflare-custom-hostnames.ts), which also issues + auto-renews its cert.
resource "cloudflare_custom_hostname_fallback_origin" "publish" {
  count   = var.enable_custom_domains ? 1 : 0
  zone_id = data.cloudflare_zone.custom_domains[0].id
  origin  = local.custom_domain_fallback_hostname

  depends_on = [cloudflare_record.custom_domain_fallback]

  lifecycle {
    # Destroying the fallback origin removes SaaS routing for every customer
    # hostname in the zone. Fail the plan rather than allow a replace.
    prevent_destroy = true
  }
}

# Run the subdomain-router Worker for ALL traffic in the DEDICATED custom-domains
# zone. A `*/*` pattern is REQUIRED for Cloudflare for SaaS: per Cloudflare's
# routing matrix only `*/*` matches custom hostnames regardless of the
# customer's orange/grey cloud setting (a narrow fallback-origin route only
# matches orange-cloud). This is safe precisely because the zone is dedicated
# to custom hostnames — it does not overlap the publish zone's
# `*.${var.publish_domain}/*` route (a different zone), so platform subdomains
# and other environments sharing the publish zone are untouched. The Worker
# sees the original custom hostname and resolves it via the CUSTOM_DOMAINS KV
# map. See docs/custom-domains.md.
#
# NOTE: because the Worker intercepts every path, custom-hostname certs use
# TXT (DNS) DV validation (CF_CUSTOM_HOSTNAME_SSL_METHOD defaults to `txt`) so
# issuance does not depend on an HTTP `.well-known` challenge the Worker would
# otherwise swallow.
resource "cloudflare_worker_route" "custom_domains" {
  count       = var.enable_custom_domains ? 1 : 0
  zone_id     = data.cloudflare_zone.custom_domains[0].id
  pattern     = "*/*"
  script_name = cloudflare_worker_script.subdomain_router.name

  lifecycle {
    # Same reasoning as cloudflare_worker_route.published_apps: a replacement
    # unroutes every bring-your-own custom hostname in this zone.
    prevent_destroy = true
  }
}

# Wildcard DNS record pointing to Cloudflare (proxied for CDN + SSL).
#
# Cloudflare rejects proxied records that target reserved CIDRs
# (RFC 1918, CGNAT 100.64.0.0/10, etc) with API error 9003. The actual
# routing is handled by the Worker (`cloudflare_worker_route` above)
# which intercepts every request that matches `*.${publish_domain}/*`
# *before* the proxy ever attempts a fetch against this origin, so the
# IP itself never resolves — it just needs to be a syntactically valid
# A record that CF will accept. `192.0.2.1` (RFC 5737 TEST-NET-1
# documentation range) is the standard "this IP intentionally
# unreachable" choice that CF accepts for proxied records.
locals {
  # Compute the relative record name so that the FQDN ends up as
  # `*.${publish_domain}` regardless of zone depth.
  #   publish_domain == zone        -> "*"           (FQDN = *.shogo.one)
  #   publish_domain  = sub.zone    -> "*.sub"       (FQDN = *.sub.shogo.one)
  #   publish_domain  = a.b.zone    -> "*.a.b"       (FQDN = *.a.b.shogo.one)
  # Cloudflare appends the zone for non-FQDN-looking names, so this
  # is the canonical form.
  wildcard_record_name = (
    var.publish_domain == data.cloudflare_zone.publish.name
    ? "*"
    : "*.${trimsuffix(var.publish_domain, ".${data.cloudflare_zone.publish.name}")}"
  )
}

resource "cloudflare_record" "wildcard" {
  zone_id = data.cloudflare_zone.publish.id
  name    = local.wildcard_record_name
  content = "192.0.2.1"
  type    = "A"
  proxied = true

  # The `*.shogo.one` record was created manually before this module
  # adopted it. Without `allow_overwrite`, the cloudflare provider's
  # Create errors with "expected DNS record to not already be present
  # but already exists" instead of taking ownership of the existing
  # record. Flipping this on lets tf adopt the live record on first
  # apply, after which subsequent plans reconcile normally.
  allow_overwrite = true

  lifecycle {
    # Every published site resolves through this record. A replacement (even a
    # create_before_destroy one) briefly drops `*.${var.publish_domain}` out of
    # DNS. Fail the plan instead; in-place edits (e.g. changing `proxy`) are
    # still allowed.
    prevent_destroy = true
  }
}

# -----------------------------------------------------------------------------
# Outputs
# -----------------------------------------------------------------------------
output "publish_domain" {
  description = "Base domain for published apps"
  value       = var.publish_domain
}

output "worker_name" {
  description = "Cloudflare Worker name"
  value       = cloudflare_worker_script.subdomain_router.name
}

output "custom_domains_enabled" {
  description = "Whether Cloudflare for SaaS custom domains are provisioned for this environment."
  value       = var.enable_custom_domains
}

output "custom_domains_zone_id" {
  description = "Zone id of the dedicated custom-domains zone (null when disabled). Wire into the api ksvc as CF_CUSTOM_DOMAIN_ZONE_ID."
  value       = var.enable_custom_domains ? data.cloudflare_zone.custom_domains[0].id : null
}

output "custom_domains_kv_namespace_id" {
  description = "Workers KV namespace id for the custom-domain routing map (null when disabled). Wire this into the api ksvc as CF_CUSTOM_DOMAIN_KV_NAMESPACE_ID."
  value       = var.enable_custom_domains ? cloudflare_workers_kv_namespace.custom_domains[0].id : null
}

output "custom_domain_fallback_origin" {
  description = "Fallback-origin hostname that customers CNAME their domains at (null when disabled). Wire into the api ksvc as CUSTOM_DOMAIN_FALLBACK_ORIGIN."
  value       = local.custom_domain_fallback_hostname
}

output "server_backed_kv_namespace_id" {
  description = "Workers KV namespace id for the server-backed publish map. Wire into the api ksvc as CF_SERVER_BACKED_KV_NAMESPACE_ID so publish.ts can flag/unflag server-backed subdomains."
  value       = cloudflare_workers_kv_namespace.server_backed.id
}

output "project_bucket_cdn_host" {
  description = "Hostname project public objects are served from (SHO-491). Wire into the API as SHOGO_BUCKET_CDN_BASE when publish_domain differs from the default `cdn.<publish_domain>` derivation."
  value       = "cdn.${var.publish_domain}"
}

output "site_auth_kv_namespace_id" {
  description = "Workers KV namespace id for the published-site password gate. Wire into the api ksvc as CF_SITE_AUTH_KV_NAMESPACE_ID so publish.ts can set/clear the per-subdomain password hash."
  value       = cloudflare_workers_kv_namespace.site_auth.id
}
