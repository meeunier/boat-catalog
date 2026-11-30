# Boat Catalog

Boat make and model autocomplete with editable dimensions for marina bookings, boat profiles and other boating software.

Boaters shouldn’t have to look up exact measurements to fill out a form. Let them type “Ranger Tugs R31CB,” pick their model and review the suggested length, beam and draft.

## Packages

| Package | Use |
| --- | --- |
| [`@boat-catalog/search`](packages/search/) | Search, variant selection, dimension prefill and hull identification number decoding. |
| [`@boat-catalog/service`](packages/service/) | Serve autocomplete, model details and downloadable snapshots over HTTP. |
| [`@boat-catalog/schema`](packages/schema/) | TypeScript types for catalog snapshots, model records and measurement validation. |

See the [search and HTTP reference](docs/integration.md) for options and endpoints, and the [deployment guide](docs/deployment.md) for Cloudflare R2 publishing and Fly.io serving.

## Try it locally

Clone this repository and open it with Node.js 22.13 or later.

```sh
npm ci
npm run build
npm run check
```

To run the HTTP service against a catalog release directory or SQLite file:

```sh
VESSEL_CATALOG_RELEASE_DIR=/path/to/release npm run serve
# or
VESSEL_CATALOG_DB=/path/to/vessel-catalog.sqlite npm run serve
```

From another terminal, search by make and model and then look up the selected record:

```sh
curl --get 'http://127.0.0.1:8787/v1/search' --data-urlencode 'q=ranger tugs r31cb'
curl 'http://127.0.0.1:8787/v1/models/ranger-tugs-r-31-cb'
```

The first request returns suggestions. The second returns the model record, its resolved dimensions and any variants.

## Add it to a form

Call the HTTP service for search and lookup, or load a catalog snapshot with the TypeScript SDK and search in the browser, Node or React Native. The SDK supports aliases, common spelling mistakes and searches scoped to a make. It also supports optional grouping when several trims match the same query.

Show the suggestions in your form and call `prefillBoat` after the boater confirms a match. Pass a variant ID if they choose one.

```ts
import {
  applyCatalogDimensions,
  createVesselCatalog,
  type FieldStates,
  type ModelSuggestion,
} from '@boat-catalog/search';

const response = await fetch('http://127.0.0.1:8787/v1/snapshots/catalog.v1.json');
if (!response.ok) throw new Error(`Catalog request failed (${response.status})`);
const catalog = createVesselCatalog(await response.json());

const suggestions = catalog.searchAll('ranger tugs r31cb');

function prefillBoat(boat: ModelSuggestion, currentFields: FieldStates, variantId?: string) {
  const dimensions = catalog.resolveDimensions({ makeId: boat.makeId, modelId: boat.id, variantId });
  return applyCatalogDimensions(currentFields, dimensions);
}
```

Mark measurements the boater enters as `entered`. The helper preserves them and updates previous catalog values when the selection changes. If variants differ in draft, the helper can fill in the shared length and beam while leaving draft open. Keep manual entry available for missing measurements, boats that don’t match and modifications that affect the boat’s dimensions.

## Development

Run `npm run check` for type checking and tests.

## License

The software is available under the [MIT License](LICENSE).
