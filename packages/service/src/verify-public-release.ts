import { BUILDER_FIELDS, MODEL_FIELDS, type CatalogDetailsV1, type CatalogSnapshotV1 } from '@boat-catalog/schema';
import { createVesselCatalog } from '@boat-catalog/search';
import { lstatSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { brotliDecompressSync, gunzipSync } from 'node:zlib';
import {
  CHANGELOG, DATA_LICENSE, DATA_NOTICE, PUBLIC_DOWNLOAD, PUBLIC_DOWNLOAD_CHECKSUM,
  downloadChecksum, exportDigest, modelPayload, redirectPayload, releaseZip,
} from './public-payloads.js';
import { publicSchemas, validatePublicJson } from './public-schemas.js';
import type { CatalogChangelog, PublicManifest } from './public-types.js';
import { ARTIFACTS, sha256 } from './sqlite.js';
import { IMMUTABLE_CACHE_CONTROL, POINTER_CACHE_CONTROL, type StaticObjectDescriptor } from './static-export.js';

export interface VerifyPublicReleaseOptions {
  /** Private literals reviewed for this dataset. Compare case-insensitively after Unicode normalization. */
  disclosureTerms?: readonly string[];
}

const MANIFEST_SCHEMA = 'schemas/manifest.v1.schema.json';
const SEARCH_JSON = 'catalog.v1.json';
const SEARCH_BROTLI = 'catalog.v1.json.br';
const DETAILS_BROTLI = 'details.v1.json.br';
const POINTER_KEY = `v1/${ARTIFACTS.manifest}`;
const PRIVATE_PATH = /(?:\/volumes\/|\/users\/|\/home\/|\/private\/tmp\/|file:\/\/|[a-z]:\\users\\)/i;
const WEB_URL = /(?:https?:\/\/|www\.)/i;
const UTF8 = new TextDecoder('utf-8', { fatal: true });
const CHANGE_FIELDS = {
  make: new Set(Object.keys(BUILDER_FIELDS)),
  model: new Set([...Object.keys(MODEL_FIELDS), 'prefill_holds', 'prominence', 'group_id', 'group_label']),
};

type Files = ReadonlyMap<string, Buffer>;

function requireFile(files: Files, name: string): Buffer {
  const body = files.get(name);
  if (!body) throw new Error(`Missing public file: ${name}`);
  return body;
}

function parseJson(body: Buffer, label: string): unknown {
  try {
    return JSON.parse(UTF8.decode(body)) as unknown;
  } catch {
    throw new Error(`Invalid UTF-8 JSON in ${label}`);
  }
}

export function parsePublicManifest(body: Buffer): PublicManifest {
  const parsed = parseJson(body, 'manifest');
  validatePublicJson(MANIFEST_SCHEMA, parsed);
  const manifest = parsed as PublicManifest;
  if (manifest.release_path !== `releases/${manifest.catalog_version}`) {
    throw new Error('Public manifest release_path does not match catalog_version');
  }
  return manifest;
}

const normalize = (text: string): string => text.normalize('NFKC').toLowerCase();

export function validateDisclosureTerms(value: unknown): string[] {
  if (!Array.isArray(value) || value.length === 0 || value.some((term) => typeof term !== 'string' || !term.trim())) {
    throw new Error('Disclosure rules must be a nonempty JSON array of nonempty private search terms');
  }
  return value as string[];
}

function checkDisclosure(value: unknown, label: string, terms: readonly string[], field = ''): void {
  if (typeof value === 'string') {
    const text = normalize(value);
    if (PRIVATE_PATH.test(text) || terms.some((term) => text.includes(term)) || (field !== 'website' && WEB_URL.test(text))) {
      throw new Error(`Potential private disclosure in ${label}${field ? ` (${field})` : ''}`);
    }
  } else if (Array.isArray(value)) {
    for (const item of value) checkDisclosure(item, label, terms, field);
  } else if (value !== null && typeof value === 'object') {
    for (const [key, item] of Object.entries(value)) checkDisclosure(item, label, terms, key);
  }
}

function readLicenseFiles(files: Files, manifest: PublicManifest): void {
  const license = manifest.dataset_license;
  for (const [name, declared] of [[DATA_LICENSE, license.file], [DATA_NOTICE, license.notices]] as const) {
    if (Boolean(declared) !== Object.hasOwn(manifest.artifacts, name)) {
      throw new Error(`Public license metadata and artifacts disagree about ${name}`);
    }
    if (!declared) continue;
    const text = UTF8.decode(requireFile(files, name));
    // These files intentionally include public license URLs and approved attribution.
    if (!text.trim() || PRIVATE_PATH.test(normalize(text)) || text.includes('\0')) {
      throw new Error(`Empty or private content in ${name}`);
    }
  }
  const url = new URL(license.url);
  if (url.protocol !== 'https:' || url.username || url.password || PRIVATE_PATH.test(normalize(license.url))) {
    throw new Error('Invalid public dataset license URL');
  }
}

function uniqueIds(items: ReadonlyArray<{ id: string }>, label: string): Set<string> {
  const ids = new Set(items.map(({ id }) => id));
  if (ids.size !== items.length) throw new Error(`Duplicate IDs in ${label}`);
  return ids;
}

function expectEqual(actual: unknown, expected: unknown, label: string): void {
  if (!isDeepStrictEqual(actual, expected)) throw new Error(`Public release mismatch: ${label}`);
}

function verifyDimensions(dims: object, detail: object): void {
  for (const [key, value] of Object.entries(dims)) {
    if (Object.hasOwn(detail, key)) {
      expectEqual((detail as Record<string, unknown>)[key], value, 'measurement across snapshot and details');
    }
  }
}

function verifyReferences(snapshot: CatalogSnapshotV1, details: CatalogDetailsV1, manifest: PublicManifest) {
  for (const data of [snapshot, details]) {
    expectEqual(data.catalog_version, manifest.catalog_version, 'catalog_version');
    expectEqual(data.generated_at, manifest.generated_at, 'generated_at');
  }
  const makeIds = uniqueIds(snapshot.makes, 'snapshot makes');
  const modelIds = uniqueIds(snapshot.models, 'snapshot models');
  expectEqual(new Set(Object.keys(details.makes)), makeIds, 'make IDs across snapshot and details');
  expectEqual(new Set(Object.keys(details.models)), modelIds, 'model IDs across snapshot and details');
  for (const make of snapshot.makes) {
    const detail = details.makes[make.id]!;
    expectEqual([detail.id, detail.name], [make.id, make.name], 'make identity');
  }
  let variants = 0;
  for (const model of snapshot.models) {
    const detail = details.models[model.id]!;
    if (!makeIds.has(model.make_id)) throw new Error('A public model refers to an unknown make');
    expectEqual([detail.id, detail.make_id, detail.model, detail.vessel_type],
      [model.id, model.make_id, model.model, model.vessel_type], 'model identity');
    verifyDimensions(model.dims, detail);
    const ids = uniqueIds(model.variants ?? [], 'snapshot model variants');
    expectEqual(uniqueIds(detail.variants ?? [], 'detail model variants'), ids, 'variant IDs across snapshot and details');
    const detailVariants = new Map(detail.variants?.map((variant) => [variant.id, variant]));
    for (const variant of model.variants ?? []) verifyDimensions(variant.dims, detailVariants.get(variant.id)!);
    variants += ids.size;
  }
  const ids = { make: makeIds, model: modelIds };
  const catalog = createVesselCatalog(snapshot);
  const redirects = new Map(snapshot.redirects.map((redirect) => [`${redirect.entity}/${redirect.old_id}`, redirect]));
  if (redirects.size !== snapshot.redirects.length) throw new Error('Duplicate public redirect IDs');
  for (const redirect of redirects.values()) {
    const resolved = catalog.resolveId(redirect.old_id, redirect.entity);
    if (ids[redirect.entity].has(redirect.old_id) || resolved.status === 'unknown') {
      throw new Error('A public redirect shadows a live ID, has no target, or forms a cycle');
    }
  }
  if (details.redirects) {
    expectEqual(details.redirects.length, redirects.size, 'details redirect count');
    expectEqual(new Map(details.redirects.map((redirect) => [`${redirect.entity}/${redirect.old_id}`, redirect])), redirects,
      'redirects across snapshot and details');
  }
  expectEqual(manifest.counts, {
    makes: makeIds.size,
    models: modelIds.size,
    variants,
    families: new Set(snapshot.models.map((model) => model.family).filter(Boolean)).size,
    redirects: redirects.size,
  }, 'manifest counts');
  return { catalog, ids, redirects };
}

function verifyArchive(files: Files, names: ReadonlySet<string>, required: boolean): void {
  if (!required && !files.has(PUBLIC_DOWNLOAD) && !files.has(PUBLIC_DOWNLOAD_CHECKSUM)) return;
  const archive = requireFile(files, PUBLIC_DOWNLOAD);
  if (!downloadChecksum(archive).equals(requireFile(files, PUBLIC_DOWNLOAD_CHECKSUM))) {
    throw new Error('Public download checksum mismatch');
  }
  const expected = new Map([...names].map((name) => [name, requireFile(files, name)]));
  if (!releaseZip(expected).equals(archive)) throw new Error('Public download does not match the exact release files');
}

function verifyFiles(files: Files, options: VerifyPublicReleaseOptions, requireArchive: boolean): PublicManifest {
  const manifest = parsePublicManifest(requireFile(files, ARTIFACTS.manifest));
  const terms = options.disclosureTerms?.map((term) => normalize(term.trim())) ?? [];
  const expectedArtifacts = Object.entries(manifest.artifacts);
  for (const [name, expected] of expectedArtifacts) {
    const body = requireFile(files, name);
    if (body.length !== expected.bytes || sha256(body) !== expected.sha256) throw new Error(`Public artifact checksum mismatch: ${name}`);
  }
  for (const [name, schema] of Object.entries(publicSchemas)) {
    expectEqual(parseJson(requireFile(files, name), name), schema, name);
  }
  readLicenseFiles(files, manifest);

  const search = requireFile(files, SEARCH_JSON);
  const detailsJson = gunzipSync(requireFile(files, ARTIFACTS.details));
  if (!search.equals(gunzipSync(requireFile(files, ARTIFACTS.catalog))) ||
      !search.equals(brotliDecompressSync(requireFile(files, SEARCH_BROTLI))) ||
      !detailsJson.equals(brotliDecompressSync(requireFile(files, DETAILS_BROTLI)))) {
    throw new Error('Compressed public representations differ from the corresponding JSON');
  }
  const snapshot = parseJson(search, SEARCH_JSON) as CatalogSnapshotV1;
  const details = parseJson(detailsJson, ARTIFACTS.details) as CatalogDetailsV1;
  const changelog = parseJson(requireFile(files, CHANGELOG), CHANGELOG) as CatalogChangelog;
  validatePublicJson('schemas/catalog.v1.schema.json', snapshot);
  validatePublicJson('schemas/details.v1.schema.json', details);
  validatePublicJson('changelog', changelog);
  for (const [label, data] of [[SEARCH_JSON, snapshot], [ARTIFACTS.details, details], [CHANGELOG, changelog]] as const) {
    checkDisclosure(data, label, terms);
  }
  const { catalog, ids, redirects } = verifyReferences(snapshot, details, manifest);
  expectEqual(changelog.catalog_version, manifest.catalog_version, 'changelog version');
  if (changelog.previous_catalog_version === changelog.catalog_version) throw new Error('Changelog lists its own version as previous');
  for (const change of changelog.changes) {
    if ((change.kind === 'corrected' && !change.fields?.length) ||
        change.fields?.some((field) => !CHANGE_FIELDS[change.entity].has(field))) {
      throw new Error('A changelog correction must identify the public fields that changed');
    }
    const status = catalog.resolveId(change.id, change.entity).status;
    if (status !== ({ added: 'current', corrected: 'current', redirected: 'redirected', withdrawn: 'tombstoned' } as const)[change.kind]) {
      throw new Error('A changelog entry does not resolve to the declared kind of change');
    }
  }

  const expected = new Set(expectedArtifacts.map(([name]) => name));
  for (const id of ids.model) {
    const name = `models/${id}.json`;
    expectEqual(parseJson(requireFile(files, name), 'model lookup'), modelPayload(catalog, details.models[id]!), 'model lookup payload');
    expected.add(name);
  }
  for (const [key, redirect] of redirects) {
    const name = `redirects/${key}.json`;
    expectEqual(parseJson(requireFile(files, name), 'redirect lookup'), redirectPayload(catalog, redirect), 'redirect lookup payload');
    expected.add(name);
  }
  const prefix = `v1/${manifest.release_path}`;
  const digest = exportDigest([...expected].map((name) => [`${prefix}/${name}`, sha256(requireFile(files, name))]));
  expectEqual(digest, manifest.export_sha256, 'complete public export checksum');
  expected.add(ARTIFACTS.manifest);
  verifyArchive(files, expected, requireArchive);
  for (const name of files.keys()) {
    if (!expected.has(name) && name !== PUBLIC_DOWNLOAD && name !== PUBLIC_DOWNLOAD_CHECKSUM) {
      throw new Error('Unexpected public file. Only the declared JSON, download, and legal files are allowed.');
    }
  }
  return manifest;
}

function listFiles(directory: string, parent = ''): string[] {
  return readdirSync(join(directory, parent), { withFileTypes: true }).flatMap((entry) => {
    const name = parent ? `${parent}/${entry.name}` : entry.name;
    if (entry.isDirectory()) return listFiles(directory, name);
    if (!entry.isFile()) throw new Error('Public release may only contain regular files and directories');
    return [name];
  });
}

export function verifyPublicRelease(directory: string, options: VerifyPublicReleaseOptions = {}): PublicManifest {
  const files = new Map(listFiles(directory).map((name) => [name, readFileSync(join(directory, name))]));
  return verifyFiles(files, options, false);
}

export function readPublicExport(directory: string): StaticObjectDescriptor[] {
  return listFiles(directory, 'v1').map((key) => {
    const filePath = join(directory, key);
    const body = readFileSync(filePath);
    const pointer = key === POINTER_KEY;
    const contentType = key.endsWith('.json') ? 'application/json; charset=utf-8'
      : key.endsWith('.gz') ? 'application/gzip'
      : key.endsWith('.zip') ? 'application/zip'
      : /\.(txt|sha256)$/.test(key) ? 'text/plain; charset=utf-8' : 'application/octet-stream';
    return { key, filePath, contentType, cacheControl: pointer ? POINTER_CACHE_CONTROL : IMMUTABLE_CACHE_CONTROL,
      bytes: body.length, sha256: sha256(body), pointer };
  });
}

export function verifyPublicExport(objects: readonly StaticObjectDescriptor[], options: VerifyPublicReleaseOptions = {}): Files {
  const files = new Map<string, Buffer>();
  const keys = new Set<string>();
  for (const object of objects) {
    const lowerKey = object.key.toLowerCase();
    if (keys.has(lowerKey) || object.pointer !== (object.key === POINTER_KEY) || !lstatSync(object.filePath).isFile()) {
      throw new Error('Duplicate key, unsafe file, or invalid pointer in public export');
    }
    keys.add(lowerKey);
    const body = readFileSync(object.filePath);
    if (body.length !== object.bytes || sha256(body) !== object.sha256) throw new Error('Export bytes changed after collection');
    files.set(object.key, body);
  }
  const pointer = requireFile(files, POINTER_KEY);
  const manifest = parsePublicManifest(pointer);
  const prefix = `v1/${manifest.release_path}/`;
  const release = new Map<string, Buffer>();
  for (const [key, body] of files) {
    if (key === POINTER_KEY) continue;
    if (!key.startsWith(prefix)) throw new Error('Public export contains files outside the selected release');
    release.set(key.slice(prefix.length), body);
  }
  if (!pointer.equals(requireFile(release, ARTIFACTS.manifest))) throw new Error('Public pointer and immutable manifest differ');
  verifyFiles(release, options, true);
  return files;
}
