# Preview router: per-project preview routing without per-preview DNS records

Status: **implemented**, pending Terraform apply + secret wiring + cutover.

Supersedes the per-preview DNS approach in
[`cloudflare-dns-per-preview.md`](./cloudflare-dns-per-preview.md).

## Why

The previous design gave each preview a hostname `preview--<projectId>.shogo.ai`
and, because a flat `*.shogo.ai` A record can only point at one region (US),
overrode that wildcard with **one proxied A record per live preview** pointing at
the hosting region's Kourier LB.

That scales linearly with active previews and hit the `shogo.ai` zone's
**200-record quota** (Cloudflare API error `81045` "Record quota exceeded"),
which then silently blocked new EU/India previews from being created.

## Why a dedicated `*.preview.<base>` subtree

Cloudflare Worker routes only allow a wildcard at the **start** of the hostname
— `preview--*.shogo.ai/*` is rejected with error `10022`. So a single Worker
route can't target the old `preview--{id}.shogo.ai` scheme.

Instead, previews now live under a dedicated subtree the Worker owns entirely via
a valid leading-wildcard route — the same way the publish Worker owns the
dedicated `*.shogo.one` zone:

- **Production:** `{projectId}.preview.shogo.ai`
- **Staging:** `{projectId}.preview.staging.shogo.ai`

The `projectId` is the first DNS label, which the route captures and the Worker
parses.

## How it works now

The N per-preview records are replaced by a fixed footprint:

```mermaid
flowchart LR
  visitor["visitor → {id}.preview.shogo.ai"] --> wc["*.preview.shogo.ai wildcard (proxied)"]
  wc --> route["Worker route *.preview.shogo.ai/*"]
  route --> worker["preview-router Worker"]
  worker -->|"KV get {id}"| kv["PREVIEW_REGIONS KV<br/>id -> us|eu|in"]
  worker -->|"resolveOverride"| anchor{"region?"}
  anchor -->|us| us["kourier-preview-us.shogo.ai → US LB"]
  anchor -->|eu| eu["kourier-preview-eu.shogo.ai → EU LB"]
  anchor -->|in| inn["kourier-preview-in.shogo.ai → India LB"]
```

- **1 KV namespace** `PREVIEW_REGIONS`: `projectId -> region code` (`us`/`eu`/`in`).
- **1 proxied wildcard** `*.preview.<base>` → default region LB. This is the
  request host the route matches and the `resolveOverride` source (both hosts
  must be proxied in the zone).
- **1 advanced certificate pack** covering `*.preview.<base>`. Universal SSL only
  covers the apex + a single `*.<zone>` level, so the 2nd-level (or deeper)
  wildcard needs an ACM advanced cert — mirrors the zone's existing
  `*.studio.shogo.ai` advanced cert. (Total TLS only issues per-hostname certs
  for records that exist, so it can't cover a wildcard-only subtree.)
- **1 Worker** on `*.preview.<base>/*` that reads the region from KV and
  `resolveOverride`s to that region's anchor, keeping the original
  `{id}.preview.<base>` Host so the regional DomainMapping routes to the right
  ksvc.
- **N anchor records** `kourier-preview-{us,eu,in}.shogo.ai` (proxied A → each
  region's Kourier LB). Named distinctly from the publish Worker's
  `kourier-{code}` records (owned by the per-region states) to avoid cross-state
  ownership collisions.

KV is effectively unlimited, so the 200-record ceiling no longer applies. On any
KV miss / unparseable host / missing binding the Worker targets the
**default region** (same as the wildcard), so default-region previews need zero
KV state and a miss degrades to "routed to the default region" instead of a hard
failure.

## What runs where

| Piece | Location |
|---|---|
| Worker + KV + wildcard + cert + anchors + route | `terraform/modules/preview-router` (takes a `region_anchors` map + `default_region` + `preview_base_domain`); instantiated in `terraform/environments/edge-global` (production: us/eu) and `terraform/environments/staging` (single `staging` region) |
| Preview host construction | `getPreviewSubdomain()` in `apps/api/src/lib/knative-project-manager.ts` (`{projectId}.preview.{env?}.{base}`) |
| KV write/delete (per region) | `apps/api/src/lib/cloudflare-preview-region-kv.ts` |
| Wiring | `KnativeProjectManager.createPreviewDomainMapping` → `setPreviewRegion(projectId)`; `deletePreviewDomainMapping` → `clearPreviewRegion(projectId)` |
| API env | `CF_PREVIEW_REGIONS_KV_NAMESPACE_ID` in all `k8s/overlays/{staging,production-*}/api-service.yaml` (from the `custom-domains-config` secret) |
| Backfill | `scripts/backfill-preview-regions-kv.sh` (selects by `shogo.io/component=preview-domain` label) |

The module is namespaced by `preview_base_domain`, so prod (`preview.shogo.ai`)
and staging (`preview.staging.shogo.ai`) instances coexist in the same `shogo.ai`
zone with distinct wildcards, certs, anchors, routes, KV namespaces, and Worker
names.

The API derives its region code from `REGION_ID` (`us-ashburn-1`→`us`,
`eu-frankfurt-1`→`eu`, `staging`→`staging`). Writes are
best-effort: a CF failure never blocks a DomainMapping create/delete.

## Test in staging first (recommended)

Staging is single-region (`us-ashburn-1`, `REGION_ID=staging`) and its previews
are `{id}.preview.staging.shogo.ai`. Deploying the staging instance validates the
full mechanism (advanced wildcard cert goes active, route fires, KV read,
`resolveOverride`, Host preservation, the dev-server/HMR WebSocket path) at zero
production risk. The more-specific staging route `*.preview.staging.shogo.ai/*`
also takes precedence over the prod route `*.preview.shogo.ai/*`, shielding
staging once prod is applied.

Because `default_region = staging` and the lone anchor targets the staging
Kourier LB, staging previews route correctly even with an empty KV — so no
backfill is required there.

1. `terraform apply` on `staging` (scoped: `-target=module.preview_router`).
   Capture `preview_regions_kv_namespace_id`.
2. Wait for the advanced cert pack `*.preview.staging.shogo.ai` to reach
   `active` (a few minutes; DCV is automatic on CF nameservers).
3. Add the KV namespace id to the `custom-domains-config` secret in the staging
   namespace, then roll the staging API so new previews self-register in KV.
4. Verify a new staging preview loads through the Worker:
   ```bash
   curl -sI https://<staging-project-id>.preview.staging.shogo.ai   # expect 200
   ```
   Open it in the browser and confirm HMR / live reload still works.

Once staging looks good, proceed to production.

## Rollout (order matters)

The Worker route intercepts **all** `*.preview.shogo.ai` traffic the moment it
exists. Because this is a NEW subtree, no existing preview is affected until the
API starts minting `{id}.preview.shogo.ai` hostnames — so the cutover is safe:

1. **Apply Terraform** (`edge-global`, via the terraform.yml `workflow_dispatch`
   apply on the S3 backend). Creates the KV namespace, the wildcard, the advanced
   cert pack, the 3 anchors, the Worker, and the route. Capture
   `preview_regions_kv_namespace_id`. Wait for the cert pack to go `active`.
2. **Wire the secret**: add `CF_PREVIEW_REGIONS_KV_NAMESPACE_ID` (= step 1 value)
   to the `custom-domains-config` secret in **every** production region
   namespace, then roll the API. From now on new previews are
   `{id}.preview.shogo.ai` and self-register their region in KV.
3. **Backfill** any previews created in the gap (optional — new previews
   self-register; this seeds the few created between the API roll and KV being
   readable):
   ```bash
   CF_API_TOKEN=<kv-capable-token> \
   CF_ACCOUNT_ID=<account-id> \
   CF_PREVIEW_REGIONS_KV_NAMESPACE_ID=<from step 1> \
   scripts/backfill-preview-regions-kv.sh        # add --dry-run first to preview
   ```
4. **Verify** a new EU preview routes correctly:
   `curl -sI https://<eu-project-id>.preview.shogo.ai`.

## Migration of existing previews & cleanup of old records

Existing previews keep their old `preview--{id}.shogo.ai` DomainMappings and keep
working via the old `*.shogo.ai` wildcard + their per-preview records until their
pod is next (re)created, at which point the API creates a `{id}.preview.shogo.ai`
DomainMapping instead. Clients re-read `previewUrl` from the API each session, so
the URL updates transparently on the next cold start.

Once the fleet has cycled, the old `preview--*.shogo.ai` A records (and their
Total TLS certs) are fully redundant and can be deleted to reclaim quota — list
`preview--*` A records and delete those whose project has a live
`{id}.preview.shogo.ai` DomainMapping. Orphans were already cleared during the
2026-06-27 quota incident.

## Notes / caveats

- `cloudflare-dns.ts` (the old `upsert/deletePreviewDnsRecord`) is no longer
  wired into the manager. It is kept for reference/rollback but writes nothing.
- The token must carry `Workers KV Storage:Edit`. The helper prefers
  `CF_CUSTOM_HOSTNAMES_TOKEN` (already KV-capable and paired with `CF_ACCOUNT_ID`
  in `custom-domains-config`) and falls back to `CF_API_TOKEN`.
- Region codes in `REGION_CODE_BY_ID` (helper) and `anchorFor()` (Worker) must
  stay in sync.
- The Terraform `CLOUDFLARE_API_TOKEN` needs `SSL and Certificates:Edit` (for the
  advanced cert pack) in addition to `Workers Scripts:Edit`, `Workers Routes:Edit`,
  `Workers KV Storage:Edit`, and `DNS:Edit`.
```


## User-app proxies and the edge secret

The API routes that serve a user's app — `/api/preview/{projectId}/render*`,
`/api/preview/{projectId}/ports/{port}/render*` and
`/api/published/{subdomain}/api*` — exist for these Workers. A browser
that calls them directly on a Studio/API host is served the app as
first-party HTML on that origin, with the visitor's session attached; the
published proxy would also hand the visitor's cookies to the app.

So both Worker scripts stamp `x-shogo-edge-auth: <SHOGO_EDGE_PROXY_SECRET>` on
every request they forward to the API, dropping any copy the client sent
first, and the API refuses the three route families unless the header matches
(its 404 is the same body an unknown route gets). The API also refuses them on
a Studio/API host without a valid header, so a self-hosted API on its own
domain keeps working.

- Terraform: `edge_proxy_secret` on `modules/preview-router` and
  `modules/publish-hosting-oci` (bound to the Workers as `EDGE_PROXY_SECRET`).
- API: `SHOGO_EDGE_PROXY_SECRET`, from the `api-secrets` k8s secret
  (`EDGE_PROXY_SECRET` in the GitHub environment).
- **One switch, five behaviours.** `isNonEdgeUserAppProxyRequest(headers)` is
  true only when the API holds the secret *and* the request did not carry it.
  The CSRF skip, the reflected `Origin` + `credentials`, the published proxy's
  `cookie`/`authorization` forwarding, the dropped `set-cookie` and the sandbox
  CSP all key off it, so with no secret every one of them keeps its previous
  value — the image can ship ahead of the terraform apply with no visible
  difference.
- **Deploy runbook.** (1) merge and roll the API image — inert; (2) set
  `EDGE_PROXY_SECRET` (one value) in the `staging`, `edge-global`,
  `production-us` and `production-eu` GitHub environments; (3) apply terraform so the
  Workers start sending the header (ignored while the API has no secret);
  (4) re-run the deploy so `api-secrets` carries `SHOGO_EDGE_PROXY_SECRET` into
  the pod and enforcement starts, with the Workers already sending it.
  Stopping after step 1 or 3 leaves the routes as they are today, never broken.
- Local desktop mode has no secret: its previews use
  `/api/projects/{id}/preview/*` on loopback, and any user-app proxy response
  to an untrusted caller is served with
  `Content-Security-Policy: sandbox allow-scripts allow-forms allow-popups`, so
  it runs on an opaque origin. A self-hosted API on its own domain is trusted
  and unchanged.

## Origin edge authentication (SHO-757)

Cloudflare's IP ranges are shared, so after the LBs were narrowed to Cloudflare
ranges a request that skipped our zone was still possible: point your own
Cloudflare account at the origin IP with our `Host` header and reach the origin
with our WAF, bot rules and rate limits out of the picture. The origin now
requires proof that a request came through **our** zone.

- **Zone (Terraform, `edge-global`):** a `cloudflare_ruleset` on phase
  `http_request_late_transform` sets `x-shogo-edge-auth` to
  `var.edge_proxy_secret` on every request, with `operation = "set"` so a
  client-supplied value is overwritten. Same secret the Workers send
  (`EDGE_PROXY_SECRET` = `SHOGO_EDGE_PROXY_SECRET` in `api-secrets`). The rule
  only exists while the secret is set.
- **API (`apps/api/src/middleware/api-auth-gate.ts`, `edgeOriginGate`):** on a
  Studio/API host (`isStudioOrApiHost` — the enumerated platform host set, plus
  `SHOGO_TUNNEL_WS_URL`, `getFrontendUrl()`, `SHOGO_CLOUD_URL`,
  `ALLOWED_ORIGINS`) a request without the header is refused with
  `403 {"error":"edge_required"}` in `enforce` mode, logged + counted
  (`edge_origin.missing`) in `report` mode, and untouched in `off` mode. `off`
  also when the secret is unset. `X-Original-Host` (set by the Studio nginx on
  its `/api/` proxy) counts as the logical host, and either `Host` or
  `X-Original-Host` matching is enough — a client cannot dodge the check with a
  spoofed `X-Original-Host`.
- **Studio nginx (`apps/mobile/nginx.conf`):** the same check on the SPA host
  (server-level map on `$http_x_shogo_edge_auth`); `report` writes an
  `edge_origin_missing` marker line to stdout, `enforce` returns the same 403.
  Kubelet probes and in-cluster calls arrive with a non-platform `Host` and are
  not touched.
- **Not checked:** previews (`{id}.preview.shogo.ai`), published apps
  (`{sub}.shogo.one`), customer domains, `localhost`, `*.svc.cluster.local`,
  reserved hosts such as `learn.shogo.ai`.
- **Callers that skip Cloudflare** carry the header themselves: the peer-region
  proxy (`region-peer-proxy.ts`) stamps it on `proxyToPeer` and
  `callPeerInternal` (peer URLs are direct origin IPs); metal hosts and GitHub
  runners call a Cloudflare-fronted host (`studio.shogo.ai`,
  `studio.staging.shogo.ai`, `eu.studio.shogo.ai`); workspace runtimes on metal
  use `SHOGO_PUBLIC_API_URL` (the public host), Knative runtimes an in-cluster
  name.
- **Rollout:** deploy with `SHOGO_EDGE_ORIGIN_MODE=off` (the default) → apply
  the Terraform transform rule → set `vars.EDGE_ORIGIN_MODE=report` and deploy
  → read `[edge-origin] missing edge header` / `edge_origin.missing` for a full
  day (heartbeats, wakes, publish, desktop tunnel, probes, runners, peer writes,
  custom domains) → set `enforce` per region. The mode is a deploy-time
  placeholder (`SHOGO_EDGE_ORIGIN_MODE_PLACEHOLDER`), so the flip is a GitHub
  environment variable, never a code change.
- **`/api/admin*`:** blocked from non-allow-listed IPs in the zone's
  `http_request_firewall_custom` ruleset (rule `admin_api_ip_allowlist`, first
  in evaluation order, `enabled` only while `admin_allowed_ips` is non-empty,
  `log` first then `block`). Hono's router percent-decodes before matching, so
  `rejectObfuscatedAdminPath` in the API 403s any path that only decodes,
  de-duplicates or lower-cases into `/api/admin*`.

## WebSocket upgrades through the per-port proxy

A per-port preview forwards Vite's HMR socket. That branch is built from a
clone of the incoming request (`new Request(target, request)`) rather than from
a header bag, so the handshake headers (`Connection`, `Upgrade`,
`Sec-WebSocket-*`) travel with it, and the edge secret is written onto the
clone's (mutable) headers. Covered by
`preview-worker-routing.integration.test.ts`.
