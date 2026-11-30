# Serving and Deployment Architecture

Boat Catalog splits serving into three layers so every read hits the fastest possible path with zero egress fees and atomic releases.

## Architecture

| Access pattern | Served from | Why |
| --- | --- | --- |
| **Interactive autocomplete** (`@boat-catalog/search`) | Client memory (loaded once from Cloudflare R2 + CDN) | The full ~16k-model search snapshot is ~0.90 MB Brotli (~1.16 MB gzip). Fetching once from an immutable CDN URL gives **0 ms network RTT** per keystroke. |
| **Model details & redirects** (`/v1/releases/<ver>/models/<id>.json`) | Cloudflare R2 behind Cloudflare CDN + Tiered Cache | Pre-fanned-out per-model JSON files serve directly from edge cache with zero compute and $0 R2 egress. |
| **HTTP Search & HIN API** (`/v1/search`, `/v1/makes`, `/v1/hin`) | Warm multi-region Node container on Fly.io (`512mb` RAM) behind Cloudflare | The in-memory search index holds ~16k models (~95 MB V8 heap / ~340 MB RSS, ~560 ms index build), which exceeds typical serverless isolate limits. A warm 512 MB Node machine avoids cold starts and answers queries in a few milliseconds. |

## Atomic Release Layout in Cloudflare R2

`boat-catalog-publish` exports every release into immutable versioned paths and flips a single short-TTL pointer strictly last:

```text
v1/
  manifest.v1.json                              Cache-Control: public, max-age=60, stale-while-revalidate=300
  releases/<catalog_version>/
    manifest.v1.json                            Cache-Control: public, max-age=31536000, immutable
    catalog.v1.json                             Cache-Control: public, max-age=31536000, immutable
    catalog.v1.json.gz                          Cache-Control: public, max-age=31536000, immutable
    catalog.v1.json.br                          Cache-Control: public, max-age=31536000, immutable
    details.v1.json.gz                          Cache-Control: public, max-age=31536000, immutable
    details.v1.json.br                          Cache-Control: public, max-age=31536000, immutable
    models/<model-id>.json                      Cache-Control: public, max-age=31536000, immutable
    redirects/make/<old-id>.json                Cache-Control: public, max-age=31536000, immutable
    redirects/model/<old-id>.json               Cache-Control: public, max-age=31536000, immutable
```

All exported JSON payloads are rebuilt from public schema allowlists at every nesting level. Raw SQLite files are omitted by default so public exports contain strictly allowlisted JSON (pass `--include-sqlite` only when exporting an already-public SQLite database). If any immutable object fails to upload, `v1/manifest.v1.json` is never updated. Republishing the same `catalog_version` with identical bytes is idempotent; republishing different bytes under an existing immutable version is refused unless `--force` is passed.

## 1. Publish a Release to Cloudflare R2

Create an R2 bucket (for example `boat-catalog-data`), attach a custom domain (for example `data.boatcatalog.com`) with Cloudflare **Tiered Cache** enabled, and create an R2 API token with Object Read & Write permissions on that bucket.

```sh
npm ci && npm run build

# Dry-run export and upload plan first
node packages/service/dist/publish-bin.js r2 \
  --release-dir /path/to/release \
  --dry-run

# Publish atomically (data objects -> immutable release manifest -> v1/manifest.v1.json pointer)
R2_ACCOUNT_ID=... \
R2_BUCKET=boat-catalog-data \
R2_ACCESS_KEY_ID=... \
R2_SECRET_ACCESS_KEY=... \
node packages/service/dist/publish-bin.js r2 \
  --release-dir /path/to/release
```

### Instant Rollback

Because previous releases remain immutable under `v1/releases/<catalog_version>/`, rolling back flips only the top-level pointer:

```sh
R2_ACCOUNT_ID=... \
R2_BUCKET=boat-catalog-data \
R2_ACCESS_KEY_ID=... \
R2_SECRET_ACCESS_KEY=... \
node packages/service/dist/publish-bin.js rollback \
  --version <previous_catalog_version>
```

## 2. Deploy the HTTP Search API on Fly.io

The container boots directly from `VESSEL_CATALOG_ORIGIN_URL`, verifies every artifact's SHA-256 against `manifest.v1.json`, pins the verified bytes in memory, and serves `/v1/search`, `/v1/makes`, `/v1/models/:id`, `/v1/hin/:hin`, and `/v1/snapshots/*` with Brotli and gzip negotiation.

```sh
fly launch --no-deploy --copy-config
fly secrets set VESSEL_CATALOG_ORIGIN_URL=https://data.boatcatalog.com/v1
fly deploy
```

To add regions for lower global latency (for example US East and Europe):

```sh
fly scale count 2 --region sea,iad
```

When a new catalog release is published to R2, restart machines (`fly machine restart` or a rolling deploy) so they pick up the new `v1/manifest.v1.json`. No Docker rebuild is needed.

## 3. Recommended Cloudflare Rules

- **Static data domain (`data.boatcatalog.com`)**: Respect origin `Cache-Control` headers, enable **Tiered Cache**, and add CORS `Access-Control-Allow-Origin: *` via an R2 bucket CORS policy (`GET`, `HEAD`).
- **API domain (`api.boatcatalog.com` → Fly.io)**: Respect origin `Cache-Control` (`public, max-age=60` on search/model JSON, `no-store` on `/v1/health`) so repeated queries hit Cloudflare edge cache.
