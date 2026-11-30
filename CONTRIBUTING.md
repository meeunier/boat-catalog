# Contributing to Boat Catalog

Use the issue tracker to report a missing model, a duplicate, a mistaken measurement, or a broken redirect. Include the catalog version, the public make and model IDs when available, the boat's designation and configuration, and which published fields are wrong. For measurements, include the proposed value, unit and measurement basis. If evidence can be shared publicly, link to it. If it is confidential, say that separately and wait for a maintainer to provide a private route. Keep private source files, account details and individual boat or booking records out of the issue tracker.

For SDK, schema or service changes, use a small fictional fixture when the change needs a regression test. Run `npm ci` and `npm run check` with Node 22.13 or later.

## Dataset corrections and changelog

The maintainer reviews the evidence and redistribution rights privately, applies a correction to the source catalog, compares the next export with the last published version and checks that existing IDs still resolve. For a duplicate, the old ID should resolve to the surviving record when the match is confirmed. For a withdrawal without a replacement, record a tombstone. Use the same live ID for a correction to a name or measurement.

Each immutable release includes `changelog.v1.json`. List the previous release version (`null` for the initial release). For each reviewed change, record the `make` or `model` entity, its public ID, and the kind `added`, `corrected`, `redirected` or `withdrawn`. Use the retired ID for a redirect or withdrawal. For field corrections, list the public field names and describe the public result. Keep internal evidence, source priorities and intake decisions in the private review record. The changelog is part of the verified export and is publicly downloadable with the dataset.

```json
{
  "format": "vessel-catalog.changelog",
  "version": 1,
  "catalog_version": "2026.01.02-example",
  "previous_catalog_version": "2026.01.01-example",
  "summary": "Corrected the beam for the Example 28.",
  "changes": [
    {
      "entity": "model",
      "id": "example-28",
      "kind": "corrected",
      "fields": ["beam_mm"],
      "summary": "Corrected the beam to 3,100 mm."
    }
  ]
}
```

See [deployment and publication](docs/deployment.md) for the export, verification, promotion and rollback steps.
