# Search and HTTP reference

See the [README](../README.md) for a local example and a form integration.

## Search SDK

| Call | Use |
| --- | --- |
| `searchAll(query, options?)` | Search across makes and models. Options include make, vessel type and length filters. |
| `searchMakes(query)` | Suggest makes. An empty query returns an empty list. |
| `searchFamilies(makeId, query?)` | List or search the families recorded for a make. |
| `searchModels(makeId, query, options?)` | Find models within a selected make. An empty query lists its models. |
| `listVariants(modelId)` | List a model’s named configurations. |
| `resolveDimensions({ makeId, modelId, variantId })` | Get eligible form values and identify fields affected by variants or prefill holds. |
| `resolveId(id)` | Check whether a model ID is current, redirected, withdrawn or unknown. |
| `decodeHin(hin)` | Decode a hull identification number and look up the builder. |

The SDK runs in browsers, Node and React Native (Hermes). The ranking is deterministic across platforms and tested against [golden fixtures](../tests/golden/).

**Normalisation.** Text is case-folded and diacritics are removed. Punctuation and spacing separate tokens, and so does a boundary between letters and digits. A decimal point between digits stays inside the token. As a result `R31cb` = `R-31 CB`, `C28` = `C-28`, `45CC` = `45 CC`, `Cdory` = `C-Dory` and `Bénéteau` = `Beneteau`. `Oceanis 40.1` and `Oceanis 401` never match each other. Typing `oceanis 40` ranks `Oceanis 40` first and then the longer designations.

**Match tiers.** In order:

1. Exact compact key.
2. Prefix that ends on a token boundary.
3. Prefix inside a token.
4. Every query token matches, in any order. Numbers must match exactly, except a trailing partial number.
5. Substring.

`searchAll` also tries every split of a leading make name or alias followed by the model (`ranger r31cb`, `searay sundancer 320`, `gb 42 classic`). A query that is only a make lists that make's models.

**Search modes.** `searchAll` and `searchModels` accept `mode: 'models' | 'grouped' | 'variants'` (default `'models'`):

- `'models'`: one row per published model (no series grouping, no inline variants).
- `'grouped'`: equivalent to `simplify: true` — collapses sibling models sharing a `group_id` into one representative without expanding variants.
- `'variants'`: equivalent to `variants: 'inline'` — lists published configurations alongside base models.

Passing `mode` alongside a conflicting `simplify` or `variants` option throws a `TypeError` (or returns HTTP `400` from the service).

**Simplify.** `searchAll` and `searchModels` accept `simplify: true` (or `mode: 'grouped'`; default false, so results and golden orderings are unchanged without it). Matching models that share a make, vessel type and `group_id` collapse into their top-ranked member, which carries `groupedCount`, `groupLabel` and `groupMembers` (rank order, itself first) when it stands for more than one model. A member stays on its own ahead of the collapsed remainder when its canonical designation (never an alias) has at least one distinguishing token (absent from `groupLabel` or from a matched sibling) and either (a) the query matches its designation, full name, or `<make or alias> <designation>` exactly (`Bennington 22 LFB`, `Bennington Marine 22 LFB`), or (b) the query contains every token of its designation and one of those tokens is absent from both `groupLabel` and every matched sibling (`Bennington 22 LFB Limited`). Base queries whose tokens all appear in `groupLabel` and every sibling (`Lagoon 380`, `Catalina 30`) still collapse. Both the in-memory and SQLite FTS engines share this rule (`exactTrimFlags`). `limit` counts results after grouping.

**Inline variants.** Pass `mode: 'variants'` or `variants: 'inline'` to SDK calls to `searchAll` or `searchModels` (or to the HTTP service with `engine=memory`) to list published configurations alongside base models. The option also works with the worker-backed browser client.

```ts
const rows = catalog.searchAll('Catalina 30', { mode: 'variants' });
const keyFor = (row: (typeof rows)[number]) => JSON.stringify([row.id, row.variantId]);
const dimensionsFor = (row: (typeof rows)[number]) =>
  catalog.resolveDimensions({ modelId: row.id, variantId: row.variantId });
```

Use `displayName` for plain-text `<input>` values and accessible names, `primaryLabel` and `secondaryLabel` for structured rendering (for example bold `primaryLabel` followed by regular `secondaryLabel` when non-null), and both IDs for row identity. Every suggestion guarantees `displayName` equals `primaryLabel` when `secondaryLabel` is `null`, or `primaryLabel + ' ' + secondaryLabel` otherwise, with `secondaryLabel: null` on base rows, grouped rows and non-splittable variants. Each variant row also includes its published `variantName`, variant ID and measurements eligible for prefill. A base row has no variant ID. `variantCount` counts the parent model’s configurations on either row. Two configurations with the same published name can have the same label.

When a base model matches ahead of its own configurations, those configurations stay clustered immediately beneath their parent row in rank order; a configuration that matches more specifically than its parent stays at its higher rank. Global queries that exactly match a make name and empty make listings return base rows. The result limit counts both types of row. When `simplify: true` and `variants: 'inline'` are combined directly, surviving base models keep their variants below them and variants of collapsed sibling models are suppressed unless the query matches them directly. Length bounds apply to the published base length or the effective length of each configuration independently. Omit `mode` and `variants` for model-only results.

### Prefill and variants

An unknown make returns an empty list from `searchModels`. `resolveDimensions` returns `null` for an unknown or incompatible make, model or variant. It follows make and model redirects and reports a replaced model ID in `redirectedFrom`.

Until a variant is selected, the resolver returns measurements shared by all variants. It lists variant-dependent measurements in `unresolvedFields` and sets `variantRequired` when a variant choice affects the result. Lengths are compared in integer millimetres when every variant has a millimetre value. When any variant lacks millimetres, the variants must agree in feet. The resolver compares measured values independently of the printed measurement text and basis. It uses the parent value when it matches the shared measurement. Otherwise it uses a shared variant measurement, preferring the most precise stated value when only feet rounding differs.

Values marked for reference only are excluded from prefill and listed in `heldFields`. The original values are available in `heldValues` and full model details. `draftFt` is the maximum draft. The resolver also returns `draftMinFt` and `draftMaxFt`.

`applyCatalogDimensions` preserves fields marked `entered`, replaces previous catalog values and clears values that no longer apply. Its default fields are `loaFt`, `beamFt` and `draftFt`. Pass `{ fields }` as the third argument to specify other fields.

**HIN.** The decoder reads the format in use since August 1984: MIC, serial, a month letter A to L, a production-year digit and a two-digit model year. Spaces, hyphens and a two-letter country prefix are ignored. Older formats are reported as `format: 'unsupported'` with the MIC still extracted. The builder comes from the catalog's `mic_codes`. When several builders share a MIC, the result lists them all in `makeCandidates` and leaves `make` null.

## Browser helpers

[`@boat-catalog/browser`](../packages/browser/) keeps the page responsive while the catalog loads. `createCatalogClient(endpoint, options?)` resolves the manifest, fetches the snapshot, and parses and indexes it in a Web Worker. It returns the `VesselCatalog` queries above as promises. Indexing the full catalog blocks a thread for about half a second on a fast laptop, so run it in the worker, not on the page. When a worker cannot start, the client indexes on the main thread with the same API.

`createInlineCombobox(options)` lists results in place below a text field, following the WAI-ARIA combobox pattern with list autocomplete. The list can fill and scroll inside a fixed space, so typing never moves the rest of the form. See the [package README](../packages/browser/README.md) for markup and options.

## HTTP service (optional, self-hosted)

Web and mobile apps normally load `catalog.v1.json` once from the static CDN and query it client-side with `@boat-catalog/search` (zero server compute). If you want a server-side HTTP API instead, run `@boat-catalog/service` on your own Node 22.13+ host or container (512 MB+ RAM):

```sh
# Boot directly from a static CDN/R2 origin (recommended for containers)
VESSEL_CATALOG_ORIGIN_URL=https://data.catalog.boats/v1 npm run serve
# Or serve a local release directory or SQLite file
VESSEL_CATALOG_RELEASE_DIR=/path/to/releases/v1 npm run serve
VESSEL_CATALOG_DB=/path/to/vessel-catalog.sqlite npm run serve
```

See the [hosting and deployment guide](deployment.md) for the Cloudflare R2 CDN layout, mirroring, and container self-hosting.

The service defaults to `127.0.0.1:8787`. Set `HOST` and `PORT` to change the address, `CORS_ORIGIN` to control which origins can read responses, and `VESSEL_CATALOG_LOG=1` for request logs.

The service loads the release into memory at startup, SQLite file included. All lookups use the SDK, so there is no external database. Every download is served from those verified bytes, and the FTS engine reads a private copy of them, so rebuilding into the same release directory never changes what a running service serves under its ETags. From a release directory, every artifact is read from the generation that `current` points at (resolved once; a directory without `current` is read directly), the gzip snapshots are served as stored, and the service refuses to start if their checksums differ from `manifest.v1.json`. A read that fails its checksum or finds a file missing is retried up to three times, 25 ms apart, before that error is raised. With only a database, the service rebuilds the snapshots from its tables. The SQLite file, when present, also provides `engine=fts`. Programmatic use: `createServer(options)` returns an unstarted `http.Server`, and `createRequestHandler(release)` returns a handler for other adapters.

| Endpoint | Notes |
| --- | --- |
| `GET /v1/health` | Status, catalog version, counts, engines, uptime. `no-store`. |
| `GET /v1/manifest` | Release manifest with artifact checksums. |
| `GET /v1/makes?q=&limit=` | Make autocomplete. |
| `GET /v1/makes/:makeId/families?q=` | Families under a make. Follows make redirects (`redirectedFrom`). |
| `GET /v1/makes/:makeId/models?q=&family=&limit=&mode=&simplify=&variants=` | Models under a make. Accepts `mode=models\|grouped\|variants`, `simplify=1`, and `variants=none\|inline`. Echoes `mode` when supplied, `simplify: true` when grouping is active, and `variants: "inline"` when variants are expanded. |
| `GET /v1/search?q=&make=&type=&min_loa_ft=&max_loa_ft=&limit=&engine=memory\|fts&mode=&simplify=&variants=` | Global ranked autocomplete. `type` accepts a comma-separated list for the memory engine. With `make` and no `q`, both engines list the make's models in display-name order. `min_loa_ft` and `max_loa_ft` match a model when its own LOA or any variant's own LOA satisfies every bound given, in both engines (with `variants=inline`, each row is checked against its own effective LOA). `mode=models\|grouped\|variants` selects the result granularity (and echoes `"mode"` in the response); `mode=grouped` (or `simplify=1`/`true`) collapses floorplan/series groups in both engines (`groupedCount`, `groupLabel`, `groupMembers`) and adds `"simplify": true`; `mode=variants` (or `variants=inline`) lists published configurations alongside base models on `engine=memory` (adding `"variants": "inline"`) and returns `400` on `engine=fts`. Conflicting `mode`/`simplify`/`variants` parameters return `400`. Without these parameters, responses are unchanged. |
| `GET /v1/models/:id?variant=` | Full record, resolved dimensions, variants with dimensions. A redirected ID returns 200 with `redirectedFrom` and `redirectChain`. A tombstoned ID returns 410. |
| `GET /v1/hin/:hin` | HIN decoding and builder match. |
| `GET /v1/snapshots/catalog.v1.json.gz`, `catalog.v1.json.br`, `details.v1.json.gz`, `details.v1.json.br`, `vessel-catalog.sqlite` | Downloads as stored, with a strong `ETag` (SHA-256) and `If-None-Match` → 304. `Cache-Control: public, max-age=60, must-revalidate`. Only `?v=<sha256>` equal to the served representation's SHA-256 (its `ETag` value) gives `public, max-age=31536000, immutable`; any other `?v=`, including a catalog version, does not. |
| `GET /v1/snapshots/catalog.v1.json`, `details.v1.json` | The same JSON, Brotli- or gzip-encoded when `Accept-Encoding` allows it (quality values honoured, preferring `br` over `gzip` over `identity`), so `fetch().json()` works in browsers and React Native. Each representation has its own strong ETag (SHA-256 of the served bytes) and `Vary: Accept-Encoding`. |

Successful JSON lookups (everything except `/v1/health`) have an ETag and support 304. CORS is `*` by default, and `OPTIONS` preflight returns 204. Methods other than GET, HEAD and OPTIONS return 405 with an `Allow` header. Invalid parameters return 400, unknown routes or IDs return 404, and withdrawn IDs return 410. Errors use the body `{ "error": { "status", "code", "message" } }`.
