import assert from "node:assert/strict";
import { mock, test } from "node:test";
import { brotliCompressSync, brotliDecompressSync, gzipSync, gunzipSync } from "node:zlib";
import worker from "../src/index.ts";

const BASE = "https://catalog.example";
const RELEASE = "/v1/releases/2026.11.30-example";
const CATALOG = `${RELEASE}/catalog.v1.json`;
const MANIFEST = "/v1/manifest.v1.json";
const MODEL = `${RELEASE}/models/demo.json`;
const JSON_BYTES = Buffer.from('{"models":["demo"]}');
const BR_BYTES = brotliCompressSync(JSON_BYTES);
const GZIP_BYTES = gzipSync(JSON_BYTES);
const MANIFEST_POLICY = "public, max-age=60, stale-while-revalidate=300";
const RELEASE_POLICY = "public, max-age=31536000, immutable";

function fixture() {
  const objects = new Map([
    [CATALOG, [JSON_BYTES, '"identity-etag"']],
    [`${CATALOG}.br`, [BR_BYTES, '"br-etag"']],
    [`${CATALOG}.gz`, [GZIP_BYTES, '"gzip-etag"']],
    [MANIFEST, [JSON_BYTES, '"manifest-etag"']],
    [MODEL, [JSON_BYTES, '"model-etag"']],
  ]);
  const edge = new Map();
  const cachedUrls = [];
  const reads = [];
  mock.property(globalThis, "caches", {
    default: {
      async match(request) {
        const entry = edge.get(request.url);
        if (entry) return new Response(entry.bytes, { headers: entry.headers });
      },
      async put(request, response) {
        cachedUrls.push(request.url);
        assert.equal(response.headers.get("Content-Encoding"), null);
        assert.equal(response.headers.get("Vary"), null);
        edge.set(request.url, { bytes: await response.arrayBuffer(), headers: response.headers });
      },
    },
  });

  const read = (method, key) => {
    reads.push([method, key]);
    const entry = objects.get(`/${key}`);
    if (!entry) return null;
    const [bytes, httpEtag] = entry;
    return {
      httpEtag,
      size: bytes.length,
      ...(method === "GET" ? { body: new Response(bytes).body } : {}),
    };
  };
  const bucket = { head: (key) => read("HEAD", key), get: (key) => read("GET", key) };

  return {
    reads,
    objects,
    cachedUrls,
    async fetch(path, init, { cf, rawPath } = {}) {
      const request = new Request(BASE + path, init);
      if (cf) Object.defineProperty(request, "cf", { value: cf });
      if (rawPath) Object.defineProperty(request, "url", { value: BASE + rawPath });
      const tasks = [];
      const response = await worker.fetch(request, { CATALOG_BUCKET: bucket }, {
        waitUntil: (promise) => tasks.push(promise),
      });
      await Promise.all(tasks);
      return response;
    },
  };
}

test.before(() => {
  Object.defineProperty(globalThis, "caches", { configurable: true, writable: true });
});
test.afterEach(() => mock.restoreAll());

const accept = (encoding) => ({ headers: { "Accept-Encoding": encoding } });
const bytesOf = async (response) => Buffer.from(await response.arrayBuffer());

test("serves the stored Brotli, gzip and identity representations", async () => {
  const f = fixture();
  for (const [header, encoding, bytes, decode] of [
    ["gzip, Br;q=0.4", "br", BR_BYTES, brotliDecompressSync],
    ["gzip", "gzip", GZIP_BYTES, gunzipSync],
    [undefined, null, JSON_BYTES, (body) => body],
  ]) {
    const response = await f.fetch(CATALOG, header ? accept(header) : undefined);
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("Content-Encoding"), encoding);
    assert.equal(response.headers.get("X-Catalog-Content-Encoding"), encoding ?? "identity");
    assert.equal(response.headers.get("Content-Type"), "application/json; charset=utf-8");
    assert.equal(response.headers.get("Content-Length"), String(bytes.length));
    assert.equal(response.headers.get("Vary"), "Accept-Encoding");
    const wire = await bytesOf(response);
    assert.deepEqual(wire, bytes);
    assert.deepEqual(decode(wire), JSON_BYTES);
  }
});

test("uses the original Cloudflare encoding preference and honors explicit exclusions", async () => {
  const f = fixture();
  const rewritten = accept("br, gzip");
  for (const [clientAcceptEncoding, expected] of [
    ["br;q=0, *;q=0.5", "gzip"],
    ["br;q=0, gzip;q=0", null],
    ["br;q=2, gzip;q=0.7", "gzip"],
    ["*", "br"],
    ["", null],
    [null, null],
    [undefined, null],
  ]) {
    const response = await f.fetch(CATALOG, rewritten, { cf: { clientAcceptEncoding } });
    assert.equal(response.headers.get("Content-Encoding"), expected);
  }
});

test("falls back to gzip and identity when preferred objects are missing", async () => {
  const f = fixture();
  f.objects.delete(`${CATALOG}.br`);
  let response = await f.fetch(CATALOG, accept("br, gzip"));
  assert.equal(response.headers.get("Content-Encoding"), "gzip");
  response = await f.fetch(CATALOG, accept("br"));
  assert.equal(response.headers.get("Content-Encoding"), null);
  assert.deepEqual(await bytesOf(response), JSON_BYTES);
  response = await f.fetch(`${RELEASE}/missing.json`, accept("br, gzip"));
  assert.equal(response.status, 404);
  assert.equal(response.headers.get("Access-Control-Allow-Origin"), "*");
});

test("serves direct archive downloads without transport encoding", async () => {
  const f = fixture();
  f.objects.set(`${RELEASE}/release.zip`, [Buffer.from("archive"), '"zip-etag"']);
  for (const [path, type, bytes] of [
    [`${CATALOG}.br`, "application/octet-stream", BR_BYTES],
    [`${CATALOG}.gz`, "application/gzip", GZIP_BYTES],
    [`${RELEASE}/release.zip`, "application/zip", Buffer.from("archive")],
  ]) {
    const response = await f.fetch(path, accept("br, gzip"));
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("Content-Type"), type);
    assert.equal(response.headers.get("Content-Encoding"), null);
    assert.deepEqual(await bytesOf(response), bytes);
  }
});

test("serves the manifest and release with their respective caching policies", async () => {
  const f = fixture();
  const manifest = await f.fetch(MANIFEST);
  const model = await f.fetch(MODEL);
  assert.equal(manifest.headers.get("Cache-Control"), MANIFEST_POLICY);
  assert.equal(model.headers.get("Cache-Control"), RELEASE_POLICY);
  assert.equal(model.headers.get("Access-Control-Allow-Origin"), "*");
  assert.match(model.headers.get("Access-Control-Expose-Headers"), /X-Catalog-Content-Encoding/);
  const fallback = await f.fetch(MODEL, accept("br, gzip"));
  assert.equal(fallback.headers.get("Cache-Control"), `${RELEASE_POLICY}, no-transform`);
  assert.equal(fallback.headers.get("Content-Encoding"), null);
});

test("keys the edge cache by representation and public artifact, ignoring query strings", async () => {
  const f = fixture();
  await f.fetch(CATALOG, accept("br"));
  await f.fetch(CATALOG, accept("gzip"));
  await f.fetch(CATALOG);
  await f.fetch(`${CATALOG}.br`, accept("br"));
  assert.equal(new Set(f.cachedUrls).size, 4);
  f.reads.length = 0;
  for (const [header, bytes] of [["br", BR_BYTES], ["gzip", GZIP_BYTES], ["identity", JSON_BYTES]]) {
    const response = await f.fetch(`${CATALOG}?download=1`, accept(header));
    assert.deepEqual(await bytesOf(response), bytes);
  }
  assert.deepEqual(f.reads, []);
  assert.equal((await f.fetch(new URL(f.cachedUrls[0]).pathname)).status, 404);
});

test("uses variant ETags on cache misses and hits and preserves HEAD metadata", async () => {
  const f = fixture();
  const br = accept("br");
  const head = await f.fetch(CATALOG, { ...br, method: "HEAD" });
  assert.equal(head.status, 200);
  assert.equal(head.body, null);
  assert.equal(head.headers.get("Content-Encoding"), "br");
  assert.equal(head.headers.get("Content-Length"), String(BR_BYTES.length));
  assert.deepEqual(f.reads, [["HEAD", `${CATALOG.slice(1)}.br`]]);
  assert.deepEqual(f.cachedUrls, []);

  for (const [index, condition] of ['W/"other,tag", W/"br-etag"', '"br-etag"', "*"].entries()) {
    if (index === 1) await f.fetch(CATALOG, br);
    const conditional = await f.fetch(CATALOG, { headers: { ...br.headers, "If-None-Match": condition } });
    assert.equal(conditional.status, 304);
    assert.equal(conditional.body, null);
    assert.equal(conditional.headers.get("ETag"), '"br-etag"');
    assert.equal(conditional.headers.get("Vary"), "Accept-Encoding");
    assert.equal(conditional.headers.get("Content-Length"), null);
  }
  const mismatch = await f.fetch(CATALOG, { headers: { ...br.headers, "If-None-Match": '"gzip-etag"' } });
  assert.equal(mismatch.status, 200);
  assert.deepEqual(await bytesOf(mismatch), BR_BYTES);
  const cachedHead = await f.fetch(CATALOG, { ...br, method: "HEAD" });
  assert.equal(cachedHead.headers.get("Content-Length"), String(BR_BYTES.length));
  assert.equal(cachedHead.body, null);
});

test("handles preflight, health, and disallowed methods without accessing storage", async () => {
  const f = fixture();
  const options = await f.fetch(CATALOG, { method: "OPTIONS" });
  assert.equal(options.status, 204);
  assert.equal(options.body, null);
  assert.equal(options.headers.get("Access-Control-Allow-Origin"), "*");
  assert.equal(options.headers.get("Access-Control-Allow-Methods"), "GET, HEAD, OPTIONS");
  assert.equal(options.headers.get("Access-Control-Allow-Headers"), "*");
  const denied = await f.fetch(CATALOG, { method: "POST" });
  assert.equal(denied.status, 405);
  assert.equal(denied.headers.get("Allow"), "GET, HEAD, OPTIONS");
  for (const path of ["/", "/healthz"]) {
    assert.deepEqual(await (await f.fetch(path)).json(), { status: "ok" });
    assert.equal((await f.fetch(path, { method: "HEAD" })).body, null);
  }
  assert.deepEqual(f.reads, []);
});

test("rejects unsafe paths and files outside the allowed namespace", async () => {
  const f = fixture();
  for (const rawPath of [
    "/v2/file.json", "/v1/../v1/manifest.v1.json", "/v1/%2e%2e/v1/manifest.v1.json",
    "/v1/%2fmanifest.v1.json", "/v1/%255cfile.json", "/v1//manifest.v1.json",
    "/v1/./manifest.v1.json", "/v1/\\manifest.v1.json", "/v1/.secret.json", "/v1/unrecognized.bin",
  ]) {
    assert.equal((await f.fetch(rawPath, undefined, { rawPath })).status, 404, rawPath);
  }
  assert.deepEqual(f.reads, []);
});
