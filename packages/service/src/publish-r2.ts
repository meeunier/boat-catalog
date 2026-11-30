import { createHash, createHmac } from 'node:crypto';
import { ARTIFACTS } from './sqlite.js';
import { POINTER_CACHE_CONTROL, type StaticObjectDescriptor } from './static-export.js';
import { parsePublicManifest, validateDisclosureTerms, verifyPublicExport } from './verify-public-release.js';

export interface R2PublishConfig {
  /** Cloudflare R2 endpoint (for example `https://<account_id>.r2.cloudflarestorage.com`) or S3-compatible endpoint. */
  endpoint: string;
  bucket: string;
  accessKeyId: string;
  secretAccessKey: string;
  /** Signing region. Default `auto` (Cloudflare R2). */
  region?: string;
  /** Max concurrent object uploads. Default `32`. */
  concurrency?: number;
  /** Max attempts per object on transient errors. Default `3`. */
  maxAttempts?: number;
  /** Print/return the upload plan without sending any HTTP requests. */
  dryRun?: boolean;
  /** Required by publication. Private literals to check in public data and changelog text. */
  disclosureTerms?: readonly string[];
  /** Custom `fetch` implementation (tests). */
  fetchImpl?: typeof fetch;
}

export interface R2PublishResult {
  uploaded: number;
  pointersUploaded: number;
  skippedImmutable: boolean;
  totalBytes: number;
  dryRun: boolean;
}

function hmac(key: string | Buffer, data: string): Buffer {
  return createHmac('sha256', key).update(data).digest();
}

function encodeRfc3986(segment: string): string {
  return encodeURIComponent(segment).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
}

function canonicalUri(bucket: string, key: string): string {
  const parts = [bucket, ...key.split('/').filter(Boolean)].map(encodeRfc3986);
  return `/${parts.join('/')}`;
}

function formatAmzDates(now: Date): { amzDate: string; dateStamp: string } {
  const iso = now.toISOString().replace(/[:-]|\.\d{3}/g, '');
  return { amzDate: iso, dateStamp: iso.slice(0, 8) };
}

/**
 * Build AWS Signature Version 4 headers for an S3/R2 `PUT` or `GET` object request.
 */
export function signS3Request(params: {
  method: 'PUT' | 'GET';
  endpoint: string;
  bucket: string;
  key: string;
  accessKeyId: string;
  secretAccessKey: string;
  region?: string;
  payloadSha256: string;
  contentType?: string;
  cacheControl?: string;
  ifNoneMatch?: string;
  now?: Date;
}): { url: string; headers: Record<string, string> } {
  const region = params.region ?? 'auto';
  const service = 's3';
  const parsed = new URL(params.endpoint);
  const path = canonicalUri(params.bucket, params.key);
  const { amzDate, dateStamp } = formatAmzDates(params.now ?? new Date());

  const headersToSign: Record<string, string> = {
    host: parsed.host,
    'x-amz-content-sha256': params.payloadSha256,
    'x-amz-date': amzDate,
  };
  if (params.cacheControl) headersToSign['cache-control'] = params.cacheControl;
  if (params.contentType) headersToSign['content-type'] = params.contentType;
  if (params.ifNoneMatch) headersToSign['if-none-match'] = params.ifNoneMatch;

  const sortedKeys = Object.keys(headersToSign).sort();
  const canonicalHeaders = sortedKeys.map((k) => `${k}:${headersToSign[k]!.trim()}\n`).join('');
  const signedHeaders = sortedKeys.join(';');

  const canonicalRequest = [
    params.method,
    path,
    '',
    canonicalHeaders,
    signedHeaders,
    params.payloadSha256,
  ].join('\n');

  const credentialScope = `${dateStamp}/${region}/${service}/aws4_request`;
  const requestHash = sha256Hex(canonicalRequest);
  const stringToSign = ['AWS4-HMAC-SHA256', amzDate, credentialScope, requestHash].join('\n');

  const kDate = hmac(`AWS4${params.secretAccessKey}`, dateStamp);
  const kRegion = hmac(kDate, region);
  const kService = hmac(kRegion, service);
  const kSigning = hmac(kService, 'aws4_request');
  const signature = hmac(kSigning, stringToSign).toString('hex');

  const authorization = `AWS4-HMAC-SHA256 Credential=${params.accessKeyId}/${credentialScope}, SignedHeaders=${signedHeaders}, Signature=${signature}`;

  const headers: Record<string, string> = {
    Authorization: authorization,
    'x-amz-content-sha256': params.payloadSha256,
    'x-amz-date': amzDate,
  };
  if (params.contentType) headers['Content-Type'] = params.contentType;
  if (params.cacheControl) headers['Cache-Control'] = params.cacheControl;
  if (params.ifNoneMatch) headers['If-None-Match'] = params.ifNoneMatch;

  return { url: `${parsed.origin}${path}`, headers };
}

function sha256Hex(data: string | Buffer): string {
  return createHash('sha256').update(data).digest('hex');
}

class NonRetryablePublishError extends Error {
  override name = 'NonRetryablePublishError';
}

async function putObjectWithRetry(
  object: StaticObjectDescriptor,
  body: Buffer,
  config: R2PublishConfig,
  fetchImpl: typeof fetch,
): Promise<void> {
  const maxAttempts = Math.max(1, config.maxAttempts ?? 3);
  let lastError: unknown;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      const signed = signS3Request({
        method: 'PUT',
        endpoint: config.endpoint,
        bucket: config.bucket,
        key: object.key,
        accessKeyId: config.accessKeyId,
        secretAccessKey: config.secretAccessKey,
        ...(config.region ? { region: config.region } : {}),
        payloadSha256: object.sha256,
        contentType: object.contentType,
        cacheControl: object.cacheControl,
        ...(!object.pointer ? { ifNoneMatch: '*' } : {}),
      });
      const res = await fetchImpl(signed.url, {
        method: 'PUT',
        headers: signed.headers,
        body: new Uint8Array(body),
      });
      if (res.ok) return;
      if (!object.pointer && res.status === 412) {
        const existing = await fetchExistingObjectSha256(object.key, config, fetchImpl);
        if (existing === object.sha256) return;
        throw new NonRetryablePublishError(`Refusing to overwrite immutable object at ${object.key} with different bytes`);
      }
      const errText = await res.text().catch(() => '');
      const message = `PUT ${object.key} failed with HTTP ${res.status}${errText ? `: ${errText.slice(0, 200)}` : ''}`;
      if (res.status < 500 && res.status !== 429) throw new NonRetryablePublishError(message);
      lastError = new Error(message);
    } catch (error) {
      if (error instanceof NonRetryablePublishError) throw error;
      lastError = error;
      if (attempt === maxAttempts) throw error;
    }
    await new Promise((resolve) => setTimeout(resolve, 100 * 2 ** (attempt - 1)));
  }
  throw lastError;
}

async function fetchExistingObjectSha256(
  key: string,
  config: R2PublishConfig,
  fetchImpl: typeof fetch,
): Promise<string | null> {
  const signed = signS3Request({
    method: 'GET',
    endpoint: config.endpoint,
    bucket: config.bucket,
    key,
    accessKeyId: config.accessKeyId,
    secretAccessKey: config.secretAccessKey,
    ...(config.region ? { region: config.region } : {}),
    payloadSha256: sha256Hex(''),
  });
  const res = await fetchImpl(signed.url, { method: 'GET', headers: signed.headers });
  if (res.status === 404) return null;
  if (!res.ok) {
    throw new Error(`GET ${key} failed with HTTP ${res.status} while checking existing release`);
  }
  const bytes = Buffer.from(await res.arrayBuffer());
  return sha256Hex(bytes);
}

async function runPool<T>(items: readonly T[], concurrency: number, worker: (item: T) => Promise<void>): Promise<void> {
  const limit = Math.max(1, Math.min(concurrency, items.length || 1));
  let index = 0;
  let failed: unknown = null;
  const next = async (): Promise<void> => {
    while (index < items.length && failed === null) {
      const current = items[index++]!;
      try {
        await worker(current);
      } catch (error) {
        failed = error;
        return;
      }
    }
  };
  await Promise.all(Array.from({ length: limit }, () => next()));
  if (failed !== null) throw failed;
}

/**
 * Atomically publish an exported static release to Cloudflare R2 (or any S3-compatible store)
 * in three phases: all immutable data objects first, then the immutable release manifest
 * (`v1/releases/<version>/manifest.v1.json`) as a completion marker, and finally the short-TTL
 * `v1/manifest.v1.json` pointer only if every prior upload succeeded.
 */
export async function publishToR2(
  objects: readonly StaticObjectDescriptor[],
  config: R2PublishConfig,
): Promise<R2PublishResult> {
  const descriptors = objects.map((object) => ({ ...object }));
  const disclosureTerms = validateDisclosureTerms(config.disclosureTerms);
  const verified = verifyPublicExport(descriptors, { disclosureTerms });
  const immutable = descriptors.filter((obj) => !obj.pointer);
  const pointers = descriptors.filter((obj) => obj.pointer);
  const totalBytes = descriptors.reduce((sum, obj) => sum + obj.bytes, 0);

  if (config.dryRun) {
    return { uploaded: 0, pointersUploaded: 0, skippedImmutable: false, totalBytes, dryRun: true };
  }

  const fetchImpl = config.fetchImpl ?? fetch;
  const concurrency = config.concurrency ?? 32;

  // Guard immutable release paths against silent overwrites with different bytes.
  const releaseManifest = immutable.find((obj) => obj.key.endsWith(`/${ARTIFACTS.manifest}`));
  const immutableData = releaseManifest ? immutable.filter((obj) => obj !== releaseManifest) : immutable;
  let skippedImmutable = false;
  if (releaseManifest) {
    const existingHash = await fetchExistingObjectSha256(releaseManifest.key, config, fetchImpl);
    if (existingHash !== null) {
      if (existingHash === releaseManifest.sha256) {
        skippedImmutable = true;
      } else {
        throw new Error(
          `Refusing to overwrite immutable release at ${releaseManifest.key} with different bytes (existing ${existingHash.slice(0, 12)}, new ${releaseManifest.sha256.slice(0, 12)}); publish a new catalog_version`,
        );
      }
    }
  }

  // Three-phase commit:
  // 1. Upload all immutable data objects (snapshots, models, redirects).
  // 2. Upload the immutable release manifest strictly after phase 1 completes, so its presence
  //    guarantees the full release landed before a retry can skip immutable uploads.
  // 3. Flip the mutable top-level pointer strictly last.
  if (!skippedImmutable) {
    await runPool(immutableData, concurrency, async (obj) => {
      const body = verified.get(obj.key)!;
      await putObjectWithRetry(obj, body, config, fetchImpl);
    });
    if (releaseManifest) {
      const body = verified.get(releaseManifest.key)!;
      await putObjectWithRetry(releaseManifest, body, config, fetchImpl);
    }
  }

  for (const pointer of pointers) {
    const body = verified.get(pointer.key)!;
    await putObjectWithRetry(pointer, body, config, fetchImpl);
  }

  return {
    uploaded: skippedImmutable ? 0 : immutable.length,
    pointersUploaded: pointers.length,
    skippedImmutable,
    totalBytes,
    dryRun: false,
  };
}

/**
 * Instant rollback: copy an already-published immutable release manifest
 * (`v1/releases/<catalogVersion>/manifest.v1.json`) back onto the top-level `v1/manifest.v1.json` pointer.
 */
export async function rollbackR2Release(catalogVersion: string, config: R2PublishConfig): Promise<{ catalogVersion: string; sha256: string }> {
  if (!/^[A-Za-z0-9._-]+$/.test(catalogVersion) || catalogVersion === '.' || catalogVersion === '..') {
    throw new Error(`Invalid catalog_version: "${catalogVersion}"`);
  }
  const fetchImpl = config.fetchImpl ?? fetch;
  const sourceKey = `v1/releases/${catalogVersion}/${ARTIFACTS.manifest}`;
  const getSigned = signS3Request({
    method: 'GET',
    endpoint: config.endpoint,
    bucket: config.bucket,
    key: sourceKey,
    accessKeyId: config.accessKeyId,
    secretAccessKey: config.secretAccessKey,
    ...(config.region ? { region: config.region } : {}),
    payloadSha256: sha256Hex(''),
  });
  const getRes = await fetchImpl(getSigned.url, { method: 'GET', headers: getSigned.headers });
  if (!getRes.ok) {
    throw new Error(`Cannot roll back to ${catalogVersion}: GET ${sourceKey} returned HTTP ${getRes.status}`);
  }
  const manifestBytes = Buffer.from(await getRes.arrayBuffer());
  const parsed = parsePublicManifest(manifestBytes);
  if (parsed.catalog_version !== catalogVersion) {
    throw new Error(`Manifest at ${sourceKey} has catalog_version "${String(parsed.catalog_version)}", expected "${catalogVersion}"`);
  }
  const hash = sha256Hex(manifestBytes);
  if (!config.dryRun) {
    await putObjectWithRetry(
      {
        key: `v1/${ARTIFACTS.manifest}`,
        filePath: '',
        contentType: 'application/json; charset=utf-8',
        cacheControl: POINTER_CACHE_CONTROL,
        bytes: manifestBytes.length,
        sha256: hash,
        pointer: true,
      },
      manifestBytes,
      config,
      fetchImpl,
    );
  }
  return { catalogVersion, sha256: hash };
}
