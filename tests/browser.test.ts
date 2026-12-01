import type { CatalogSnapshotV1 } from '@boat-catalog/schema';
import {
  createCatalogClient,
  fetchCatalogSnapshot,
  resolveSnapshotUrl,
  serveCatalog,
  type CatalogRequest,
  type CatalogResponse,
  type CatalogWorker,
} from '@boat-catalog/browser';
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

const ORIGIN = 'https://catalog.example';
const RELEASE = 'releases/2026.01.01-test';

const fixture: CatalogSnapshotV1 = {
  format: 'vessel-catalog.snapshot', version: 1, catalog_version: '2026.01.01-test', generated_at: '2026-01-01T00:00:00Z',
  makes: [{ id: 'example-boats', name: 'Example Boats' }],
  models: [
    { id: 'example-32', make_id: 'example-boats', model: 'Cruiser 32', vessel_type: 'sail', dims: { loa_ft: 32, beam_ft: 11 },
      variants: [{ id: 'shoal', name: 'Shoal keel', dims: { draft_max_ft: 4 } }] },
    { id: 'example-40', make_id: 'example-boats', model: 'Cruiser 40', vessel_type: 'sail', dims: { loa_ft: 40, beam_ft: 13 } },
  ],
  redirects: [],
};

/** A `fetch` that serves the fixture origin and records each requested URL. */
function fakeFetch(files: Record<string, unknown> = {
  [`${ORIGIN}/v1/manifest.v1.json`]: { release_path: RELEASE },
  [`${ORIGIN}/v1/${RELEASE}/catalog.v1.json`]: fixture,
}): typeof fetch & { urls: string[] } {
  const urls: string[] = [];
  const fetcher = async (input: string | URL | Request) => {
    const url = String(input);
    urls.push(url);
    return url in files
      ? new Response(JSON.stringify(files[url]), { status: 200 })
      : new Response('missing', { status: 404 });
  };
  return Object.assign(fetcher as typeof fetch, { urls });
}

/** An in-process worker that clones every message, like a real thread boundary. */
function fakeWorker(fetcher: typeof fetch): CatalogWorker & { terminated: boolean; fail(): void } {
  const toPage = new Set<(event: { data: CatalogResponse }) => void>();
  const onError = new Set<(event: { preventDefault(): void }) => void>();
  const toWorker = new Set<(event: { data: CatalogRequest }) => void>();
  serveCatalog({
    addEventListener: (_type, listener) => { toWorker.add(listener); },
    postMessage: (message) => queueMicrotask(() => toPage.forEach((listener) => listener({ data: structuredClone(message) }))),
  }, { fetch: fetcher });
  const worker = {
    terminated: false,
    postMessage(message: CatalogRequest) {
      queueMicrotask(() => toWorker.forEach((listener) => listener({ data: structuredClone(message) })));
    },
    addEventListener(type: 'message' | 'error', listener: (event: never) => void) {
      if (type === 'message') toPage.add(listener as (event: { data: CatalogResponse }) => void);
      else onError.add(listener as (event: { preventDefault(): void }) => void);
    },
    terminate() { worker.terminated = true; },
    fail() { onError.forEach((listener) => listener({ preventDefault() {} })); },
  };
  return worker as CatalogWorker & { terminated: boolean; fail(): void };
}

describe('snapshot loading', () => {
  test('resolves the current release from an origin manifest', async () => {
    const fetcher = fakeFetch();
    assert.equal(await resolveSnapshotUrl(`${ORIGIN}/`, { fetch: fetcher }), `${ORIGIN}/v1/${RELEASE}/catalog.v1.json`);
    assert.equal(await resolveSnapshotUrl(`${ORIGIN}/v1`, { fetch: fetcher }), `${ORIGIN}/v1/${RELEASE}/catalog.v1.json`);
  });

  test('uses a direct snapshot URL as given', async () => {
    const fetcher = fakeFetch();
    assert.equal(await resolveSnapshotUrl('/data/catalog.v1.json', { fetch: fetcher }), '/data/catalog.v1.json');
    assert.deepEqual(fetcher.urls, []);
  });

  test('ignores a release path that could leave the origin', async () => {
    for (const release_path of ['../secrets', '/absolute', 'releases/../x', 'a//b']) {
      const fetcher = fakeFetch({ [`${ORIGIN}/v1/manifest.v1.json`]: { release_path } });
      assert.equal(await resolveSnapshotUrl(ORIGIN, { fetch: fetcher }), `${ORIGIN}/v1/catalog.v1.json`, release_path);
    }
  });

  test('fetches the snapshot and reports HTTP errors', async () => {
    assert.equal((await fetchCatalogSnapshot(ORIGIN, { fetch: fakeFetch() })).catalog_version, '2026.01.01-test');
    await assert.rejects(fetchCatalogSnapshot('https://missing.example', { fetch: fakeFetch() }), /returned 404/);
  });
});

describe('catalog client', () => {
  test('loads and queries the catalog through a worker', async () => {
    const fetcher = fakeFetch();
    const worker = fakeWorker(fetcher);
    const client = await createCatalogClient(ORIGIN, { createWorker: () => worker });
    const [first] = await client.searchAll('cruiser 32');
    assert.equal(first?.id, 'example-32');
    const dims = await client.resolveDimensions({ makeId: 'example-boats', modelId: 'example-32', variantId: 'shoal' });
    assert.equal(dims?.loaFt, 32);
    assert.equal(dims?.draftFt, 4);
    assert.deepEqual((await client.listVariants('example-32')).map((variant) => variant.id), ['shoal']);
    assert.equal(fetcher.urls.length, 2, 'the manifest and snapshot are fetched once');
    client.close();
    assert.ok(worker.terminated);
    await assert.rejects(client.searchAll('cruiser'), /closed/);
  });

  test('reports a failed load instead of indexing on the main thread', async () => {
    const worker = fakeWorker(fakeFetch({}));
    await assert.rejects(createCatalogClient(ORIGIN, { createWorker: () => worker }), /returned 404/);
    assert.ok(worker.terminated);
  });

  test('indexes on the main thread when no worker can start', async () => {
    const client = await createCatalogClient(ORIGIN, { createWorker: () => null, fetch: fakeFetch() });
    assert.equal((await client.searchAll('cruiser 40'))[0]?.id, 'example-40');
  });

  test('falls back to the main thread when the worker script fails', async () => {
    const fetcher = fakeFetch();
    const worker = fakeWorker(fakeFetch({}));
    worker.postMessage = () => queueMicrotask(() => worker.fail());
    const client = await createCatalogClient(ORIGIN, { createWorker: () => worker, fetch: fetcher });
    assert.ok(worker.terminated);
    assert.equal((await client.searchAll('cruiser 32'))[0]?.id, 'example-32');
  });
});
