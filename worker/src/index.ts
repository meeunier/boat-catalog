const METHODS = "GET, HEAD, OPTIONS";
const JSON_TYPE = "application/json; charset=utf-8";
const TEXT_TYPE = "text/plain; charset=utf-8";
const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": METHODS,
  "Access-Control-Allow-Headers": "*",
  "Access-Control-Expose-Headers": "ETag, Content-Length, Content-Encoding, X-Catalog-Content-Encoding",
};
const CONTENT_TYPES: ReadonlyMap<string, string> = new Map([
  ["json", JSON_TYPE],
  ["txt", TEXT_TYPE],
  ["sha256", TEXT_TYPE],
  ["zip", "application/zip"],
  ["br", "application/octet-stream"],
  ["gz", "application/gzip"],
]);
const ENCODED_SUFFIXES = { br: ".br", gzip: ".gz", identity: "" } as const;
type Encoding = keyof typeof ENCODED_SUFFIXES;

function encodingsFor(header: string | null): Encoding[] {
  const quality = new Map<string, number>();
  for (const entry of (header ?? "").split(",")) {
    const match = /^\s*(br|gzip|\*)\s*(?:;\s*q\s*=\s*(0(?:\.\d{0,3})?|1(?:\.0{0,3})?))?\s*$/i.exec(entry);
    if (match) quality.set(match[1].toLowerCase(), Number(match[2] ?? 1));
  }
  const encodings: Encoding[] = [];
  for (const encoding of ["br", "gzip"] as const) {
    if ((quality.get(encoding) ?? quality.get("*") ?? 0) > 0) encodings.push(encoding);
  }
  return [...encodings, "identity"];
}

function matchesEtag(condition: string | null, etag: string): boolean {
  if (condition === null) return false;
  if (condition.trim() === "*") return true;
  const tags = condition.matchAll(/(?:^|,)\s*(?:W\/)?("[^"]*")\s*(?=,|$)/g);
  return Array.from(tags).some((tag) => tag[1] === etag);
}

function cacheControl(key: string): string {
  if (key === "v1/manifest.v1.json") return "public, max-age=60, stale-while-revalidate=300";
  if (key.startsWith("v1/releases/")) return "public, max-age=31536000, immutable";
  return "public, max-age=60";
}

function statusResponse(request: Request, status: number, body: string | null): Response {
  return new Response(request.method === "HEAD" ? null : body, {
    status,
    headers: {
      ...CORS,
      "Cache-Control": "no-store",
      ...(body === null ? {} : { "Content-Type": status === 200 ? JSON_TYPE : TEXT_TYPE }),
      ...(status === 405 ? { Allow: METHODS } : {}),
    },
  });
}

async function serveArtifact(
  request: Request,
  bucket: R2Bucket,
  ctx: ExecutionContext,
  key: string,
  contentType: string,
): Promise<Response> {
  const negotiated = contentType === JSON_TYPE || contentType === TEXT_TYPE;
  // Cloudflare can add Accept-Encoding even when the client sent no header.
  const originalEncoding = request.cf
    ? request.cf.clientAcceptEncoding
    : request.headers.get("Accept-Encoding");
  const acceptEncoding = typeof originalEncoding === "string" ? originalEncoding : null;
  const encodings: Encoding[] = negotiated ? encodingsFor(acceptEncoding) : ["identity"];
  const origin = new URL(request.url).origin;
  const condition = request.headers.get("If-None-Match");
  const head = request.method === "HEAD";
  const policy = cacheControl(key);

  for (const encoding of encodings) {
    const cacheKey = new Request(`${origin}/__catalog_cache/v1/${encoding}/${key}`);
    const cached = await caches.default.match(cacheKey).catch(() => undefined);
    let etag: string;
    let size: string;
    let body: ReadableStream | null = null;
    if (cached) {
      etag = cached.headers.get("ETag") ?? "";
      size = cached.headers.get("Content-Length") ?? "";
      body = cached.body;
    } else {
      const objectKey = key + ENCODED_SUFFIXES[encoding];
      const downloaded = head ? null : await bucket.get(objectKey);
      const object = head ? await bucket.head(objectKey) : downloaded;
      if (!object) continue;
      etag = object.httpEtag;
      size = String(object.size);
      body = downloaded?.body ?? null;
    }

    const notModified = matchesEtag(condition, etag);
    if (body && (notModified || head)) {
      ctx.waitUntil(body.cancel().catch(() => undefined));
      body = null;
    }

    // Cache the selected bytes under a private URL with no negotiation headers.
    // Restore the HTTP representation when returning them to the client.
    if (!cached && body) {
      const bytes = new Response(body, {
        headers: {
          "Content-Type": "application/octet-stream",
          "Content-Length": size,
          "Cache-Control": `${policy}, no-transform`,
          ETag: etag,
        },
      });
      ctx.waitUntil(caches.default.put(cacheKey, bytes.clone()).catch(() => {
        console.warn("Catalog cache write failed");
      }));
      body = bytes.body;
    }

    const headers = new Headers({
      ...CORS,
      "Content-Type": contentType,
      "Cache-Control": policy,
      "X-Catalog-Content-Encoding": encoding,
      ETag: etag,
    });
    if (negotiated) headers.set("Vary", "Accept-Encoding");
    if (encoding !== "identity") headers.set("Content-Encoding", encoding);
    // Preserve an identity fallback when edge compression would otherwise transform it.
    if (negotiated && encoding === "identity" && acceptEncoding) {
      headers.set("Cache-Control", `${policy}, no-transform`);
    }
    if (size && !notModified) headers.set("Content-Length", size);
    const age = cached?.headers.get("Age");
    if (age) headers.set("Age", age);

    return new Response(body, { status: notModified ? 304 : 200, headers, encodeBody: "manual" });
  }

  return statusResponse(request, 404, "Not found");
}

export default {
  async fetch(request, env, ctx): Promise<Response> {
    if (request.method === "OPTIONS") return statusResponse(request, 204, null);
    if (request.method !== "GET" && request.method !== "HEAD") {
      return statusResponse(request, 405, "Method not allowed");
    }

    // Inspect the path before parsing the URL to retain dot segments when present.
    const path = /^https?:\/\/[^/?#\\]+(\/[^?#]*)/.exec(request.url)?.[1];
    if (path === "/" || path === "/healthz") return statusResponse(request, 200, '{"status":"ok"}');

    const key = path?.slice(1) ?? "";
    const type = CONTENT_TYPES.get(key.slice(key.lastIndexOf(".") + 1));
    if (!type || !/^v1(?:\/[a-zA-Z0-9_-][a-zA-Z0-9._-]*)+$/.test(key) || key.includes("..")) {
      return statusResponse(request, 404, "Not found");
    }

    try {
      return await serveArtifact(request, env.CATALOG_BUCKET, ctx, key, type);
    } catch {
      console.error("Catalog artifact read failed");
      return statusResponse(request, 503, "Service unavailable");
    }
  },
} satisfies ExportedHandler<Env>;
