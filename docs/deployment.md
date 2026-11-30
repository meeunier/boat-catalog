# Hosting, Mirroring, and Self-Hosting Guide

Boat Catalog follows the open reference dataset model: static release files are published to Cloudflare R2 behind Cloudflare CDN (zero server compute, $0/GB egress), and consumers bring their own runtime.

## Recommended serving patterns

| Consumer | Recommended setup | Why |
| --- | --- | --- |
| **Web & mobile apps (default)** | Client-side `@boat-catalog/search` + static `catalog.v1.json` (~0.90 MB Brotli) from the public CDN (or mirrored/bundled) | Zero server compute and **0 ms network RTT** per keystroke after a one-time immutable download. |
| **Full model spec sheets** | Static per-model JSON (`v1/releases/<ver>/models/<id>.json`) directly from CDN | Served from edge cache with zero origin compute and $0 R2 egress. |
| **Server-side HTTP `/v1/search` API** | Bring your own container/Node host (Fly.io, Cloud Run, Railway, VPS, or inside your existing Node backend) running [`Dockerfile`](../Dockerfile) / `@boat-catalog/service` with `VESSEL_CATALOG_ORIGIN_URL` | The ~16k-model search index uses ~95 MB V8 heap (~340 MB RSS) and ~560 ms to build — it fits comfortably in a 512 MB warm Node process, but exceeds Cloudflare Workers isolate limits (128 MB RAM / short CPU budget). |

> **Fair use:** The public Cloudflare R2 CDN URL is fine for development, prototypes, and normal production traffic. High-volume production applications should mirror the release files to their own bucket/CDN or bundle `catalog.v1.json` at build time.

## Atomic release layout on Cloudflare R2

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

All exported JSON payloads are rebuilt from public schema allowlists at every nesting level. Raw SQLite files are omitted by default so public exports contain strictly allowlisted JSON (pass `--include-sqlite` only when exporting an already-public SQLite database). Uploads execute in three phases (data objects → immutable release manifest → mutable `v1/manifest.v1.json` pointer), so a failed upload never exposes an incomplete release. Republishing the same `catalog_version` with identical bytes is idempotent; republishing different bytes under an existing immutable version is refused unless `--force` is passed.

## 1. Publishing or mirroring to Cloudflare R2

Create an R2 bucket (for example `boat-catalog-data`), attach a custom domain with Cloudflare **Tiered Cache** enabled, configure an R2 bucket CORS policy allowing `GET` and `HEAD` from `*`, and create an R2 API token with Object Read & Write permissions on that bucket.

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

### Instant rollback

Because previous releases remain immutable under `v1/releases/<catalog_version>/`, rolling back flips only the top-level pointer:

```sh
R2_ACCOUNT_ID=... \
R2_BUCKET=boat-catalog-data \
R2_ACCESS_KEY_ID=... \
R2_SECRET_ACCESS_KEY=... \
node packages/service/dist/publish-bin.js rollback \
  --version <previous_catalog_version>
```

## 2. Self-hosting the HTTP search API (bring your own compute)

Boat Catalog does not operate a shared hosted `/v1/search` server. If you need server-side HTTP search instead of client-side `@boat-catalog/search`, run the provided [`Dockerfile`](../Dockerfile) on your own container or Node 22.13+ host (Fly.io, Cloud Run, Railway, a VPS, or embedded inside an existing Node backend) with **at least 512 MB RAM**.

> **Why not Cloudflare Workers for `/v1/search`?** Loading and indexing the full ~16k-model search snapshot requires ~95 MB V8 heap (~340 MB RSS) and ~560 ms of startup CPU, which exceeds Workers' 128 MB isolate memory and short CPU limits. Use Workers/CDN for static files, and a warm Node process/container if you need server-side `/v1/search`.

### Docker (any host: Cloud Run, Railway, Render, VPS)

```sh
docker build -t boat-catalog-api .
docker run -p 8787:8787 \
  -e VESSEL_CATALOG_ORIGIN_URL=https://data.boatcatalog.com/v1 \
  boat-catalog-api
```

### Fly.io starter template

A starter [`fly.toml`](../fly.toml) (warm `512mb` machine, `/v1/health` check, zero cold start) is included if you want to host your own instance on Fly.io:

```sh
fly launch --no-deploy --copy-config
fly secrets set VESSEL_CATALOG_ORIGIN_URL=https://data.boatcatalog.com/v1
fly deploy
```

When a new catalog release is published to R2, restart your containers so they load the new `v1/manifest.v1.json`. No Docker rebuild is needed.

## 3. Recommended CDN cache rules

- **Static R2 custom domain:** Respect origin `Cache-Control` headers (`immutable` on `v1/releases/*`, `max-age=60, stale-while-revalidate=300` on `v1/manifest.v1.json`), enable **Tiered Cache**, and allow `GET`/`HEAD` CORS.
- **Self-hosted API behind Cloudflare:** Respect origin `Cache-Control` (`public, max-age=60` on search/model JSON, `no-store` on `/v1/health`) so repeated queries hit edge cache.
