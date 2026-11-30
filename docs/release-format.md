# Public release format

The release version identifies a fixed set of bytes. The JSON `version` identifies the wire format. `schema_version` in the manifest identifies the catalog record schema. A release can change without a wire format change.

| File | Contents |
| --- | --- |
| `manifest.v1.json` | Version, immutable `release_path`, record counts, checksums, download name, and dataset license identifier, URL and files. |
| `catalog.v1.json` | Compact make, model, variant and redirect records for search and prefill. Identical decoded JSON is available in `.gz` and `.br`. |
| `details.v1.json.gz` and `details.v1.json.br` | Full public make and model records keyed by ID. |
| `models/<id>.json` | One model's details and resolved measurements, including variant choices. |
| `redirects/<entity>/<old-id>.json` | The result of resolving a retired make or model ID, with its chain and public reason. |
| `changelog.v1.json` | A public summary and affected IDs for the release. |
| `LICENSE-DATA.txt` and, when declared, `NOTICE-DATA.txt` | The terms for the dataset, defaulting to CC0-1.0. The repository's MIT license covers the software. |

The ZIP includes the [manifest schema](../packages/service/src/schemas/manifest.v1.schema.json), [search snapshot schema](../packages/service/src/schemas/catalog.v1.schema.json), and [model details schema](../packages/service/src/schemas/details.v1.schema.json) under `schemas/`. The manifest schema also defines the changelog in `#/definitions/changelog`. The bundled standalone verifier checks the JSON, the references between files, and the file bytes. The manifest's `artifacts` entries give byte length and lowercase hexadecimal SHA-256. `export_sha256` is SHA-256 over sorted `v1/releases/<version>/<path>:<sha256>` lines joined by a newline, with no final newline. Include `artifacts` and the per-model and redirect files. The manifest and download are excluded from that aggregate. Verify the ZIP itself with the detached checksum.

## IDs, measurements, and missing values

Make and model IDs are stable across display-name corrections. Make and model IDs have separate namespaces. Variant IDs are scoped to a model. Store the IDs separately from the display label. A redirect's `new_id` points to another ID in the same namespace. Follow the chain to a live record. A `null` destination records a withdrawal with no successor. An ID absent from both the live records and redirect table is unknown. The HTTP API returns 410 for a withdrawal and 404 for an unknown record.

Length overall (`loa`), hull length and length at waterline (`lwl`) are distinct measurements. `_ft` is decimal feet, `_mm` is integer millimetres, `_kg` is kilograms, `_l` is litres, `_sqm` is square metres, `_deg` is degrees, `_kn` is knots, `_nm` is nautical miles, and `_hp` is horsepower. `_basis` describes what a measurement includes when stated. `_raw` is optional display text. Use the numbers for calculations. A draft may be a range. A fixed known draft may have equal minimum and maximum values.

Missing measurements are omitted from the search snapshot. In the full details, omitted or null optional values mean unknown. Do not replace them with zero. A variant supplies overrides for its model. Consult `prefill_holds` before using a measurement for automatic form filling. Keep the user's confirmed or entered dimensions when the catalog changes.
