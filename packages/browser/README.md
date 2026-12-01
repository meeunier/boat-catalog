# @boat-catalog/browser

Browser helpers for [`@boat-catalog/search`](../search/):

- `createCatalogClient(endpoint)` fetches, parses and indexes the snapshot in a Web Worker and returns an asynchronous `VesselCatalog`. Indexing the full catalog takes about half a second on a fast laptop and several times longer on a phone. Off the main thread, the page keeps responding while it runs.
- `createInlineCombobox(options)` lists search results in place below a text field instead of in a popup, so the list can fill and scroll inside a fixed space without moving the rest of the form while people type. It follows the WAI-ARIA combobox pattern with list autocomplete.

Both work in plain HTML pages with a bundler that understands `new Worker(new URL(..., import.meta.url))`, such as Vite, webpack 5 or Parcel. Vite pre-bundles dependencies, which breaks that pattern inside a package: add `@boat-catalog/browser` to `optimizeDeps.exclude`, or pass `createWorker` as shown below. Use `@boat-catalog/search` directly in Node and React Native.

## Load the catalog

```ts
import { createCatalogClient } from '@boat-catalog/browser';

const catalog = await createCatalogClient('https://boat-catalog-cdn.underway-infrastructure.workers.dev/v1');
const [model] = await catalog.searchAll('oceanis 40', { limit: 7 });
const dimensions = model && await catalog.resolveDimensions({ makeId: model.makeId, modelId: model.id });
```

The endpoint is a static origin that serves `v1/manifest.v1.json`, or a direct `catalog.v1.json` URL. Every `VesselCatalog` query is available and returns a promise. Call `catalog.close()` to stop the worker.

When a worker cannot start, the client indexes on the main thread with the same API. A network or HTTP error rejects the promise instead. To create the worker yourself, for example from a URL your bundler emits, pass `createWorker`. Return `null` from it to always index on the main thread:

```ts
const catalog = await createCatalogClient(origin, {
  createWorker: () => new Worker(new URL('@boat-catalog/browser/worker', import.meta.url), { type: 'module' }),
});
```

`serveCatalog(scope)` is the worker side of the protocol, for a worker that also does other work.

## List results in place

```html
<label id="boat-label" for="boat">Search by make or model</label>
<input id="boat" autocomplete="off" spellcheck="false" />
<ul id="boat-results" role="listbox" aria-labelledby="boat-label" hidden></ul>
```

```ts
import { createInlineCombobox } from '@boat-catalog/browser';

createInlineCombobox({
  input: document.querySelector('#boat')!,
  list: document.querySelector('#boat-results')!,
  find: (query) => (query.trim() ? catalog.searchAll(query, { limit: 7 }) : []),
  label: (model) => model.displayName,
  render: (model) => [document.createTextNode(model.displayName)],
  onSelect: (model) => fillDimensions(model),
});
```

Arrow keys move through results, Enter chooses the highlighted one, and a click or tap chooses a result. Escape clears the list first, then reaches the surrounding page. Each option is an `li` with `role="option"`; style the highlighted one with `[aria-selected="true"]`. Give the list a height, or place it in a container with one, and `overflow-y: auto` to keep long result lists inside the form.
