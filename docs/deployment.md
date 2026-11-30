# Download, mirror, and serve Boat Catalog

A released catalog is a set of static files. Its mutable `v1/manifest.v1.json` points to an immutable `v1/releases/<catalog_version>/` directory. The SDK searches locally. You can serve model details as static JSON or run the Node API on your own infrastructure.

## Download and verify a version

Set `ORIGIN` to the catalog host's `/v1` URL and `RELEASE_VERSION` to a version you intend to use. The current manifest identifies a version in its `catalog_version` field. Keep the full version and its checksum in your application's dependency or deployment configuration.

```sh
curl -fsS "$ORIGIN/manifest.v1.json"
release_url="$ORIGIN/releases/$RELEASE_VERSION"
curl -fsS "$release_url/release.zip" -o release.zip
curl -fsS "$release_url/release.zip.sha256" -o release.zip.sha256
shasum -a 256 -c release.zip.sha256
unzip -q release.zip -d release

npm ci
npm run build
node packages/service/dist/publish-bin.js verify --release-dir release
```

Release URLs support anonymous reads. The ZIP contains the complete editable data in JSON, gzip and Brotli representations, all per-model and redirect JSON, the immutable manifest, JSON Schemas, the release changelog and the dataset license and any accompanying notices. The detached SHA-256 checks download integrity. Get the version and checksum from a trusted release channel when you need to establish publisher identity.

## Mirror or bundle

Upload the verified `release/` contents under `v1/releases/<catalog_version>/` on your own static host. If you want to mirror the ZIP and its checksum too, put both in the same version directory. Verify the mirror by reading its immutable URLs. To offer a latest URL, copy that version's manifest to `v1/manifest.v1.json` after the version is complete. An app can point directly at the versioned directory to control when it adopts a change. Keep the data license and notices with the mirrored files.

The search client expects a JSON response from `v1/releases/<catalog_version>/catalog.v1.json`. On production hosts, verify that requesting that exact URL with `Accept-Encoding: br, gzip` returns `Content-Encoding: br` or `gzip`, with the correct decoded JSON and CORS headers when the client has a different origin. The `.br` and `.gz` artifacts are separate downloads. A direct browser request to `catalog.v1.json` still needs HTTP compression enabled. Cloudflare's `r2.dev` hostname is for development and previews. Use a production custom domain, your own CDN, or the included [`worker/`](../worker/) Cloudflare Worker template (which negotiates `.br` / `.gz` directly from R2 with edge caching and CORS) and check its headers and transfer size. [Cloudflare public bucket guide](https://developers.cloudflare.com/r2/buckets/public-buckets/)

## Run your own API

The public download works with the in-memory search engine. Serve the extracted version directly or set `VESSEL_CATALOG_ORIGIN_URL` to a pinned static origin. Use Node 22.13+ or the included Dockerfile. Start with at least 512 MB in a container for the full catalog.

```sh
VESSEL_CATALOG_RELEASE_DIR="$PWD/release" npm run serve
curl --get http://127.0.0.1:8787/v1/search --data-urlencode 'q=ranger tugs r31cb'
```

```sh
docker build -t boat-catalog-api .
docker run -p 8787:8787 \
  -e VESSEL_CATALOG_ORIGIN_URL="$ORIGIN/releases/$RELEASE_VERSION" \
  boat-catalog-api
```

The repository includes an optional `fly.toml` starting point. The Node process loads the version when it starts. Change the pinned origin and restart it to promote or roll back. See the [SDK and HTTP reference](integration.md) for endpoints and prefill behavior.

## Prepare and publish a candidate

Use a pinned, reviewed compiled release and a fresh local export directory. Record the version and reviewed changes in the private release record. Keep the private disclosure terms and supporting material in the private workspace. Exports include CC0-1.0 as the default data license and omit source notices.

```sh
npm ci
npm run build
node packages/service/dist/publish-bin.js export \
  --release-dir "$COMPILED_RELEASE" --out "$EXPORT_ROOT" \
  --changelog "$REVIEWED_CHANGELOG" --disclosure-rules "$PRIVATE_TERMS"

node packages/service/dist/publish-bin.js r2 \
  --export-dir "$EXPORT_ROOT" --disclosure-rules "$PRIVATE_TERMS" --dry-run
```

For an alternate dataset license, supply `--license-id`, `--license-url`, and `--license-file` together. Add `--notices-file` only when the alternate terms require notices. The R2 command, including its dry run, requires a nonempty JSON array of private disclosure terms. Include source names, hostnames and other identifiers to screen from the public payload. The publisher checks the configured terms, archive, exact bytes, schemas, counts and references, and rejects unexpected files such as SQLite. The verifier checks which terms accompany the exported bytes. CC0 applies to rights the publisher can waive.

After approval, configure the target R2 bucket and S3 credentials (`R2_ACCOUNT_ID` or `R2_ENDPOINT`, `R2_BUCKET`, `R2_ACCESS_KEY_ID`, and `R2_SECRET_ACCESS_KEY`). Run the same `r2` command without `--dry-run`. Uploads write immutable data, then the immutable manifest, then the mutable pointer. Immutable writes use conditional creation and only accept existing bytes if they match. Publish a new version for a correction to data, license, or changelog. Rehearse in a private staging bucket or on loopback. Serialize promotions and rollbacks for a production bucket.

For a rollback, select a previously published, verified version. The command reads its immutable manifest and copies it back to the pointer. `--dry-run` reads and checks the target without writing.

```sh
node packages/service/dist/publish-bin.js rollback --version "$PREVIOUS_VERSION" --dry-run
node packages/service/dist/publish-bin.js rollback --version "$PREVIOUS_VERSION"
```

Give immutable artifacts long-lived caches. The publisher sets `max-age=31536000, immutable` on versioned files and `max-age=60, stale-while-revalidate=300` on the mutable manifest. After a promotion or rollback, check the pointer, an anonymous immutable download and a representative model. Pinned consumers continue using their selected version until you update their configuration.
