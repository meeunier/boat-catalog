# Boat Catalog Cloudflare CDN Worker

Optional zero-egress Cloudflare Worker that serves static Boat Catalog releases from an R2 bucket with transparent Brotli (`br`) and `gzip` content negotiation, edge caching, CORS headers, and `ETag` / `304 Not Modified` support.

## Setup

```sh
cp wrangler.toml.example wrangler.toml
npm install
npm test
npx wrangler deploy
```

Update `bucket_name` in `wrangler.toml` to match your R2 bucket and set `CLOUDFLARE_ACCOUNT_ID` (or `account_id`) before deploying.
