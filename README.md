# Boat Catalog

Open boat make and model dataset with a zero-dependency TypeScript search SDK and editable dimension prefill for marina bookings, boat profiles and other boating software.

Boaters shouldn’t have to look up exact measurements to fill out a form. Let them type “Catalina 36” pick their model and review the suggested length, beam and draft.

## How it is served

Boat Catalog uses versioned static files. See the [deployment guide](docs/deployment.md) to download and verify a release, mirror it to your own infrastructure, or run the Node API.

- **Web and mobile apps (recommended, zero server compute):** Load the Brotli-compressed search snapshot once from a static host (or mirror or bundle it at build time) and query it locally with [`@boat-catalog/search`](packages/search/). Every keystroke searches in memory with zero network latency. Fetch pre-built per-model detail JSON files directly from the static host when you need full specs.
- **Server-side HTTP API (bring your own compute):** If you want an HTTP `/v1/search` endpoint, run the included [`Dockerfile`](Dockerfile) or [`@boat-catalog/service`](packages/service/) on your own container or Node host (Fly.io, Cloud Run, Railway, a VPS, or inside an existing Node backend) pointed at `VESSEL_CATALOG_ORIGIN_URL`.

## Packages

| Package | Use |
| --- | --- |
| [`@boat-catalog/search`](packages/search/) | Client-side search, variant selection, dimension prefill and hull identification number decoding. Zero dependencies; runs in browsers, Node and React Native. |
| [`@boat-catalog/browser`](packages/browser/) | Browser helpers: load and index the snapshot in a Web Worker, and list search results in place below a text field. |
| [`@boat-catalog/schema`](packages/schema/) | TypeScript types for catalog snapshots, model records and measurement validation. |
| [`@boat-catalog/service`](packages/service/) | Optional self-hosted HTTP API (`Dockerfile` included) and static R2/CDN release exporter. |

See the [search and HTTP reference](docs/integration.md) for SDK options and endpoints, the [release format](docs/release-format.md) for JSON Schemas and field definitions, and [CHANGELOG-DATA.md](CHANGELOG-DATA.md) for dataset release history. Complete versioned archives (`release.zip`) are published on [GitHub Releases](https://github.com/meeunier/boat-catalog/releases).

## Add it to a form (client-side, no server required)

Fetch `manifest.v1.json` from the CDN (or load a bundled snapshot directly), then fetch the immutable `catalog.v1.json` once and search locally with `@boat-catalog/search`. The SDK supports aliases, common spelling mistakes, make-scoped search and optional grouping when several trims match the same query.

Show the suggestions in your form and call `prefillBoat` after the boater confirms a match. Pass a variant ID if they choose one.

```ts
import {
  applyCatalogDimensions,
  createVesselCatalog,
  type FieldStates,
  type ModelSuggestion,
} from '@boat-catalog/search';

const origin = 'https://your-catalog-mirror.example/v1';
const manifest = await (await fetch(`${origin}/manifest.v1.json`)).json();
const snapshotUrl = manifest.release_path
  ? `${origin}/${manifest.release_path}/catalog.v1.json`
  : `${origin}/catalog.v1.json`;

const response = await fetch(snapshotUrl);
if (!response.ok) throw new Error(`Catalog request failed (${response.status})`);
const catalog = createVesselCatalog(await response.json());

const suggestions = catalog.searchAll('ranger tugs r31cb');

function prefillBoat(boat: ModelSuggestion, currentFields: FieldStates, variantId?: string) {
  const dimensions = catalog.resolveDimensions({ makeId: boat.makeId, modelId: boat.id, variantId });
  return applyCatalogDimensions(currentFields, dimensions);
}
```

Mark measurements the boater enters as `entered`. The helper preserves them and updates previous catalog values when the selection changes. If variants differ in draft, the helper can fill in the shared length and beam while leaving draft open. Keep manual entry available for missing measurements, boats that don’t match and modifications that affect the boat’s dimensions.

## Self-host the HTTP service (optional)

If your application needs a server-side HTTP API instead of client-side search, run `@boat-catalog/service` on any Node 22.13+ host or container with at least 512 MB RAM:

```sh
npm ci
npm run build

VESSEL_CATALOG_ORIGIN_URL="$ORIGIN/releases/$RELEASE_VERSION" npm run serve
# or against a local release directory / SQLite file:
# VESSEL_CATALOG_RELEASE_DIR=/path/to/release npm run serve
```

From another terminal:

```sh
curl --get 'http://127.0.0.1:8787/v1/search' --data-urlencode 'q=ranger tugs r31cb'
curl 'http://127.0.0.1:8787/v1/models/ranger-tugs-r-31-cb'
```

## Development

Run `npm run check` for type checking and tests (Node.js 22.13 or later). See [CONTRIBUTING.md](CONTRIBUTING.md) to report a catalog correction or contribute software changes.

## License

The software is available under the [MIT License](LICENSE). The default for the dataset is [CC0 1.0 Universal](https://creativecommons.org/publicdomain/zero/1.0/). Each release declares its terms in the manifest and includes `LICENSE-DATA.txt` in `release.zip`. An override can include a `NOTICE-DATA.txt` file when applicable.
