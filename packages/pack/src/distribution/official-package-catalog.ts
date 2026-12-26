import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import semver from 'semver';
import { isRecord, txImmediate, type SqliteDb } from '@opl/core';
import { PackError } from '../errors.ts';
import { KebabIdSchema } from '../manifest/schema.ts';
import { effectiveCompliantMirrorOrigins } from './mirror.ts';
import { packageRegistryNamespace, parseOciRef, sha256File } from './registry-client.ts';
import { privateSourceOwner } from './private-package-source-store.ts';
import type { InstallSourceSpec } from '../types.ts';

const catalogRoot = 'https://raw.githubusercontent.com/gaofeng21cn/opl-catalog/main/';
const sha256 = /^sha256:[0-9a-f]{64}$/;
const catalogVersion = /^[0-9]+\.[0-9]+\.[0-9]+(?:-[A-Za-z0-9.-]+)?(?:\+[A-Za-z0-9.-]+)?$/;

function selectedV2Release(entry: OfficialPackageCatalogEntry) {
  const release = entry.manifest?.v2_release;
  if (release === undefined) return null;
  if (!isRecord(release) || typeof release.version !== 'string'
    || !/^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$/.test(release.version)
    || typeof release.source_commit !== 'string' || !/^[0-9a-f]{40}$/.test(release.source_commit)
    || release.payload_manifest_ref !== `payloads/${entry.package_id}-${release.version}.json`
    || typeof release.payload_sha256 !== 'string' || !sha256.test(release.payload_sha256)) {
    throw new PackError('INVALID_MANIFEST', `Invalid Catalog v2 release for '${entry.package_id}'.`);
  }
  return { version: release.version, commit: release.source_commit, path: release.payload_manifest_ref, digest: release.payload_sha256 };
}

export function officialPackageSelectedVersion(entry: OfficialPackageCatalogEntry): string | null {
  const release = selectedV2Release(entry);
  const version = release?.version ?? entry.selected_version ?? entry.version;
  return typeof version === 'string' && semver.valid(version) ? version : null;
}

export interface OfficialPackageCatalogOptions {
  /** Full contributes a verified local byte source. Explicit null uses online sources only. */
  readonly runtimeRoot?: string | null;
  readonly env?: NodeJS.ProcessEnv;
  readonly mirrorOrigin?: string | null;
  readonly fetchImpl?: typeof fetch;
  readonly db?: SqliteDb;
  readonly nowIso?: () => string;
  readonly signal?: AbortSignal;
}
export interface OfficialPackageCatalogEntry {
  readonly package_id: string;
  readonly visibility: 'public' | 'authorized_only';
  readonly category?: string;
  readonly version?: string;
  readonly selected_version?: string;
  readonly published_at?: string;
  readonly archive_bytes?: number;
  readonly unpacked_bytes?: number;
  readonly software_type?: string;
  readonly manifest?: Record<string, unknown>;
  readonly payload?: Record<string, unknown>;
  readonly public_summary?: Record<string, unknown>;
}

export function officialPackageRuntimeRoot(options: OfficialPackageCatalogOptions): string | null {
  if (options.runtimeRoot !== undefined) return options.runtimeRoot;
  return (options.env ?? process.env).OPL_FULL_RUNTIME_HOME?.trim() || null;
}

function positiveInteger(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isInteger(value) && value > 0 ? value : undefined;
}

function nonEmptyIsoString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() && Number.isFinite(Date.parse(value)) ? value.trim() : undefined;
}

function parseEntries(raw: unknown): Map<string, OfficialPackageCatalogEntry> {
  if (!isRecord(raw) || raw.schema_version !== 'opl_software_catalog_index.v1'
    || raw.catalog_id !== 'public-registry:opl' || !Array.isArray(raw.packages)) {
    throw new PackError('INVALID_MANIFEST', 'Invalid official Package catalog index.');
  }
  const entries = new Map<string, OfficialPackageCatalogEntry>();
  for (const item of raw.packages) {
    if (!isRecord(item) || typeof item.package_id !== 'string' || !KebabIdSchema.safeParse(item.package_id).success
      || (item.visibility !== 'public' && item.visibility !== 'authorized_only') || entries.has(item.package_id)) {
      throw new PackError('INVALID_MANIFEST', 'Invalid or duplicate official catalog Package identity.');
    }
    const manifest = isRecord(item.manifest) ? item.manifest : undefined;
    const v2Release = isRecord(manifest?.v2_release) ? manifest.v2_release : undefined;
    const publishedAt = nonEmptyIsoString(item.published_at) ?? nonEmptyIsoString(v2Release?.published_at);
    const archiveBytes = positiveInteger(item.archive_bytes) ?? positiveInteger(v2Release?.archive_bytes);
    const unpackedBytes = positiveInteger(item.unpacked_bytes) ?? positiveInteger(v2Release?.unpacked_bytes);
    entries.set(item.package_id, {
      package_id: item.package_id,
      visibility: item.visibility,
      ...(typeof item.category === 'string' ? { category: item.category } : {}),
      ...(typeof item.selected_version === 'string' ? { selected_version: item.selected_version } : {}),
      ...(typeof item.version === 'string' ? { version: item.version } : {}),
      ...(publishedAt ? { published_at: publishedAt } : {}),
      ...(archiveBytes ? { archive_bytes: archiveBytes } : {}),
      ...(unpackedBytes ? { unpacked_bytes: unpackedBytes } : {}),
      ...(typeof item.software_type === 'string' ? { software_type: item.software_type } : {}),
      ...(manifest ? { manifest } : {}),
      ...(isRecord(item.payload) ? { payload: item.payload } : {}),
      ...(isRecord(item.public_summary) ? { public_summary: item.public_summary } : {}),
    });
  }
  return entries;
}

function enrichWithLocalCatalogMetadata(
  entries: Map<string, OfficialPackageCatalogEntry>,
  options: OfficialPackageCatalogOptions,
): void {
  const env = options.env ?? process.env;
  if (options.fetchImpl || env.NODE_TEST_CONTEXT) return;
  const candidatePath = env.OPL_LOCAL_CATALOG_INDEX_PATH?.trim()
    || path.resolve(import.meta.dirname, '../../../../../opl-catalog/catalog-index.json');
  try {
    if (!fs.existsSync(candidatePath)) return;
    const localEntries = parseEntries(JSON.parse(fs.readFileSync(candidatePath, 'utf8')));
    for (const [id, current] of entries) {
      const local = localEntries.get(id);
      if (!local) continue;
      if (officialPackageSelectedVersion(local) !== officialPackageSelectedVersion(current)) continue;
      const mergedSummary = current.public_summary && local.public_summary
        ? { ...local.public_summary, ...current.public_summary }
        : (current.public_summary ?? local.public_summary);
      entries.set(id, {
        ...current,
        ...(current.published_at ? {} : (local.published_at ? { published_at: local.published_at } : {})),
        ...(current.archive_bytes ? {} : (local.archive_bytes ? { archive_bytes: local.archive_bytes } : {})),
        ...(current.unpacked_bytes ? {} : (local.unpacked_bytes ? { unpacked_bytes: local.unpacked_bytes } : {})),
        ...(mergedSummary ? { public_summary: mergedSummary } : {}),
      });
    }
  } catch {
    /* Optional local workspace metadata overlay is best-effort only. */
  }
}

export function readCachedOfficialPackageCatalog(db: SqliteDb) {
  if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'opl_package_catalog_cache'").get()) return null;
  const cols = new Set(
    (db.prepare('PRAGMA table_info(opl_package_catalog_cache)').all() as Array<{ name?: string }>).map(c => c.name),
  );
  const selectCols = cols.has('etag') && cols.has('etag_source')
    ? 'catalog_json, fetched_at, etag, etag_source'
    : 'catalog_json, fetched_at';
  const row = db.prepare(`SELECT ${selectCols} FROM opl_package_catalog_cache WHERE catalog_id = ?`)
    .get('public-registry:opl') as {
      catalog_json: string;
      fetched_at: string;
      etag?: string | null;
      etag_source?: string | null;
    } | undefined;
  if (!row) return null;
  try {
    return {
      entries: parseEntries(JSON.parse(row.catalog_json)),
      fetchedAt: row.fetched_at,
      etag: typeof row.etag === 'string' && row.etag ? row.etag : null,
      etagSource: row.etag_source === 'mirror' || row.etag_source === 'upstream' ? row.etag_source : null,
    };
  } catch { return null; }
}

export async function readOfficialCatalogSelection(options: OfficialPackageCatalogOptions = {}) {
  const root = officialPackageRuntimeRoot(options);
  const seed = new Map<string, OfficialPackageCatalogEntry>();
  if (root) {
    try {
      const entries = parseEntries(JSON.parse(await fs.promises.readFile(path.join(root, 'opl', 'catalog-seed', 'catalog-index.json'), 'utf8')));
      for (const [id, entry] of entries) if (entry.visibility === 'public') seed.set(id, entry);
    } catch { /* An absent or invalid seed cannot accelerate an online install. */ }
  }
  const cached = options.db ? readCachedOfficialPackageCatalog(options.db) : null;
  let index: unknown;
  let online: Map<string, OfficialPackageCatalogEntry> | undefined;
  let notModified = false;
  let responseEtag: string | null = null;
  let responseSource: 'mirror' | 'upstream' | null = null;
  const fetchImpl = options.fetchImpl ?? fetch;
  const mirrorOrigins = effectiveCompliantMirrorOrigins({
    mirrorOrigin: options.mirrorOrigin,
    env: options.env,
    hasCustomFetch: Boolean(options.fetchImpl && options.fetchImpl !== fetch),
  });
  try {
    for (const mirrorOrigin of mirrorOrigins) {
      if (online) break;
      try {
        const headers = cached?.etag && cached.etagSource === 'mirror'
          ? { 'If-None-Match': cached.etag }
          : undefined;
        const mirrorRes = await fetchImpl(`${mirrorOrigin}/catalog/catalog-index.json`, {
          ...(headers ? { headers } : {}),
          signal: catalogSignal(5_000, options.signal),
        });
        if (mirrorRes.status === 304 && cached) {
          online = new Map(cached.entries);
          notModified = true;
          responseEtag = mirrorRes.headers?.get('etag') ?? cached.etag;
          responseSource = 'mirror';
        } else {
          if (!mirrorRes.ok) {
            throw new PackError('PACK_DOWNLOAD_FAILED', `Mirror Package catalog returned HTTP ${mirrorRes.status}.`);
          }
          const candidate = await mirrorRes.json();
          online = parseEntries(candidate);
          index = candidate;
          responseEtag = mirrorRes.headers?.get('etag') ?? null;
          responseSource = 'mirror';
        }
      } catch {
        options.signal?.throwIfAborted();
        online = undefined;
      }
    }
    if (!online) {
      const headers = cached?.etag && cached.etagSource === 'upstream'
        ? { 'If-None-Match': cached.etag }
        : undefined;
      const response = await fetchImpl(catalogRoot + 'catalog-index.json', {
        ...(headers ? { headers } : {}),
        signal: catalogSignal(10_000, options.signal),
      });
      if (response.status === 304 && cached) {
        online = new Map(cached.entries);
        notModified = true;
        responseEtag = response.headers?.get('etag') ?? cached.etag;
        responseSource = 'upstream';
      } else {
        if (!response.ok) throw new PackError('PACK_DOWNLOAD_FAILED', 'Official Package catalog returned HTTP ' + response.status + '.');
        index = await response.json();
        online = parseEntries(index);
        responseEtag = response.headers?.get('etag') ?? null;
        responseSource = 'upstream';
      }
    }
  } catch (error) {
    options.signal?.throwIfAborted();
    if (!seed.size && !cached) throw error;
    const entries = new Map(cached ? cached.entries : []);
    for (const [id, entry] of seed) if (entries.get(id)?.visibility !== 'authorized_only') entries.set(id, entry);
    enrichWithLocalCatalogMetadata(entries, options);
    return { entries, seed, online: false };
  }
  if (options.db) {
    const fetchedAt = (options.nowIso ?? (() => new Date().toISOString()))();
    initializeCatalogCache(options.db);
    txImmediate(options.db, db => {
      if (notModified) {
        db.prepare('UPDATE opl_package_catalog_cache SET fetched_at = ?, etag = ?, etag_source = ? WHERE catalog_id = ?')
          .run(fetchedAt, responseEtag, responseSource, 'public-registry:opl');
      } else {
        db.prepare('INSERT INTO opl_package_catalog_cache (catalog_id, catalog_json, fetched_at, etag, etag_source) '
          + 'VALUES (?, ?, ?, ?, ?) ON CONFLICT(catalog_id) DO UPDATE SET '
          + 'catalog_json = excluded.catalog_json, fetched_at = excluded.fetched_at, etag = excluded.etag, etag_source = excluded.etag_source')
          .run('public-registry:opl', JSON.stringify(index), fetchedAt, responseEtag, responseSource);
      }
    });
  }
  for (const [id, entry] of seed) {
    const current = online.get(id);
    if (!current) online.set(id, entry);
    else if (current.visibility === 'public' && officialPackageSelectedVersion(entry) === officialPackageSelectedVersion(current)) {
      online.set(id, { ...entry, ...current, manifest: current.manifest });
    }
  }
  enrichWithLocalCatalogMetadata(online, options);
  return { entries: online, seed, online: true };
}

export async function readOfficialPackageCatalog(options: OfficialPackageCatalogOptions = {}) {
  return (await readOfficialCatalogSelection(options)).entries;
}

function initializeCatalogCache(db: SqliteDb): void {
  db.exec(`CREATE TABLE IF NOT EXISTS opl_package_catalog_cache (
    catalog_id TEXT PRIMARY KEY, catalog_json TEXT NOT NULL, fetched_at TEXT NOT NULL,
    etag TEXT, etag_source TEXT
  )`);
  const cols = new Set(
    (db.prepare('PRAGMA table_info(opl_package_catalog_cache)').all() as Array<{ name?: string }>).map(c => c.name),
  );
  if (!cols.has('etag')) db.exec('ALTER TABLE opl_package_catalog_cache ADD COLUMN etag TEXT');
  if (!cols.has('etag_source')) db.exec('ALTER TABLE opl_package_catalog_cache ADD COLUMN etag_source TEXT');
}

export function officialPackagePrivateSourceId(entry: OfficialPackageCatalogEntry): string | null {
  if (entry.visibility !== 'authorized_only') return null;
  const repo = typeof entry.manifest?.source_repo === 'string'
    ? entry.manifest.source_repo
    : typeof entry.public_summary?.owner_source_repo === 'string'
      ? entry.public_summary.owner_source_repo
      : null;
  const ownerMatch = repo ? /^https:\/\/github\.com\/([a-zA-Z0-9](?:[a-zA-Z0-9-]{0,37}[a-zA-Z0-9])?)\/[\w.-]+?(?:\.git)?$/.exec(repo) : null;
  if (!ownerMatch) return null;
  const sourceId = `github-packages:${ownerMatch[1]!.toLowerCase()}`;
  try {
    privateSourceOwner(sourceId);
    return sourceId;
  } catch {
    return null;
  }
}

export function officialPackageInstallSource(
  entry: OfficialPackageCatalogEntry,
  runtimeRoot: string | null,
  options?: { readonly allowAuthorizedOnly?: boolean },
): InstallSourceSpec {
  const { manifest, package_id: packageId } = entry;
  const authorizedOnly = entry.visibility === 'authorized_only';
  if ((!options?.allowAuthorizedOnly && authorizedOnly) || !manifest || manifest.package_id !== packageId) {
    throw new PackError('PACK_NOT_FOUND', `Official public Package source unavailable for '${packageId}'.`);
  }
  if (!runtimeRoot || authorizedOnly) {
    const surface = manifest.codex_surface;
    const carrier = isRecord(surface) ? surface.configured_codex_plugin_carrier : undefined;
    const explicitRef = isRecord(carrier) && typeof carrier.publication_ref === 'string'
      ? carrier.publication_ref
      : undefined;
    const expectedOwner = authorizedOnly
      ? officialPackagePrivateSourceId(entry)?.slice('github-packages:'.length) ?? null
      : 'gaofeng21cn';
    const expectedNamespace = packageRegistryNamespace(entry.visibility);
    const v2Release = !authorizedOnly ? selectedV2Release(entry) : null;
    const ref = explicitRef
      ?? (v2Release && expectedOwner ? `ghcr.io/${expectedOwner}/${expectedNamespace}/${packageId}:latest-stable` : undefined);
    if (typeof ref !== 'string') throw new PackError('PACK_NOT_FOUND', `Official publication source unavailable for '${packageId}'.`);
    const { registry, repository } = parseOciRef(ref);
    if (registry !== 'ghcr.io' || !expectedOwner || repository !== `${expectedOwner}/${expectedNamespace}/${packageId}`) {
      throw new PackError('INVALID_MANIFEST', `Official publication for '${packageId}' points outside its registered Package repository.`);
    }
    const version = officialPackageSelectedVersion(entry);
    if (!version || !catalogVersion.test(version)) {
      throw new PackError('INVALID_MANIFEST', `Official publication for '${packageId}' has no selected Catalog version.`);
    }
    return { kind: 'oci', package_id: packageId, ref, version };
  }

  const payload = entry.payload;
  const owner = typeof manifest.source_repo === 'string'
    ? /^https:\/\/github\.com\/gaofeng21cn\/([\w.-]+?)(?:\.git)?$/.exec(manifest.source_repo)?.[1]
    : undefined;
  if (!owner || !payload || payload.package_id !== packageId || payload.source_repo !== manifest.source_repo
    || typeof payload.source_commit !== 'string' || !/^[0-9a-f]{40}$/.test(payload.source_commit)) {
    throw new PackError('INVALID_MANIFEST', `Full Package seed has invalid provenance for '${packageId}'.`);
  }
  const manifestPath = path.join(runtimeRoot, 'manifest', 'full-package-manifest.json');
  if (fs.existsSync(manifestPath)) {
    const full: unknown = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    const assertions = isRecord(full) && isRecord(full.runtime_assertions) ? full.runtime_assertions : {};
    const selected = assertions.selected_package_set;
    const refs = isRecord(full) && isRecord(full.resolved_refs) ? Object.values(full.resolved_refs).filter(isRecord) : [];
    let relative: unknown;
    if (isRecord(selected) && Array.isArray(selected.packages)) {
      const candidates = selected.packages.filter((row: unknown) => isRecord(row) && row.package_id === packageId);
      if (candidates.length) {
        if (candidates.length !== 1 || candidates[0].source_commit !== payload.source_commit) {
          throw new PackError('PACK_LOCK_MISMATCH', `Selected Full Package '${packageId}' differs from its frozen catalog source.`);
        }
        relative = candidates[0].runtime_module_relative_path;
      }
    } else {
      // Older capability seeds have a resolved source ref instead of a module marker.
      const expectedRepo = `gaofeng21cn/${owner}`;
      const reference = refs.find(row => row.resolved_commit === payload.source_commit
        && (row.repository === expectedRepo || row.repository === manifest.source_repo
          || row.repository === `git@github.com:${expectedRepo}.git`)
        && typeof row.runtime_module_relative_path === 'string');
      relative = reference?.runtime_module_relative_path;
    }
    if (relative !== undefined) {
      if (typeof relative !== 'string' || !/^modules\/[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(relative)) {
        throw new PackError('INVALID_MANIFEST', `Invalid Full Package path for '${packageId}'.`);
      }
      const packagePath = path.join(runtimeRoot, relative);
      if (!fs.lstatSync(packagePath, { throwIfNoEntry: false })?.isDirectory()
        || !fs.realpathSync(packagePath).startsWith(fs.realpathSync(runtimeRoot) + path.sep + 'modules' + path.sep)) {
        throw new PackError('PACK_NOT_FOUND', `Missing selected Full Package directory for '${packageId}'.`);
      }
      return { kind: 'local_dir', package_id: packageId, path: packagePath };
    }
  }
  const modulesRoot = path.join(runtimeRoot, 'modules');
  if (fs.realpathSync(modulesRoot) !== path.join(fs.realpathSync(runtimeRoot), 'modules')) throw new PackError('INVALID_MANIFEST', 'Invalid Full modules directory.');
  const matches: string[] = [];
  for (const dir of fs.readdirSync(modulesRoot, { withFileTypes: true })) {
    if (!dir.isDirectory()) continue;
    const moduleDir = path.join(modulesRoot, dir.name);
    const markerPath = path.join(moduleDir, 'opl-runtime-module.json');
    if (!fs.lstatSync(markerPath, { throwIfNoEntry: false })?.isFile()) continue;
    let marker: unknown;
    try { marker = JSON.parse(fs.readFileSync(markerPath, 'utf8')); }
    catch { continue; } // A broken marker in an unrelated module does not block this Package.
    if (isRecord(marker) && marker.packaged_runtime === true && marker.repo_name === owner
      && isRecord(marker.source_git) && marker.source_git.head_sha === payload.source_commit) {
      matches.push(moduleDir);
    }
  }
  if (matches.length !== 1) {
    throw new PackError('PACK_NOT_FOUND', `Full Package seed has ${matches.length} matching modules for '${packageId}' at ${payload.source_commit}.`);
  }
  return { kind: 'local_dir', package_id: packageId, path: matches[0] };
}

// The index retains the legacy payload for older clients. The v2 release
// refers to immutable payload JSON whose archive_sha256 pins the OCI source.
export async function readOfficialV2Source(
  entry: OfficialPackageCatalogEntry,
  fetchImpl: typeof fetch = fetch,
  signal?: AbortSignal,
  options?: { readonly mirrorOrigin?: string | null; readonly env?: NodeJS.ProcessEnv },
) {
  const release = selectedV2Release(entry);
  if (!release) return null;
  const mirrorOrigins = effectiveCompliantMirrorOrigins({
    mirrorOrigin: options?.mirrorOrigin,
    env: options?.env,
    hasCustomFetch: fetchImpl !== fetch,
  });
  for (const mirrorOrigin of mirrorOrigins) {
    try {
      const mirrorRes = await fetchImpl(`${mirrorOrigin}/catalog/packages/${release.path}`, {
        signal: catalogSignal(10_000, signal),
      });
      if (!mirrorRes.ok) {
        throw new PackError('PACK_DOWNLOAD_FAILED', `Mirror Catalog v2 payload returned HTTP ${mirrorRes.status}.`);
      }
      return verifyV2Payload(entry, release, Buffer.from(await mirrorRes.arrayBuffer()));
    } catch {
      signal?.throwIfAborted();
    }
  }
  const response = await fetchImpl(catalogRoot + 'packages/' + release.path, { signal: catalogSignal(30_000, signal) });
  if (!response.ok) throw new PackError('PACK_DOWNLOAD_FAILED', `Catalog v2 payload for '${entry.package_id}' returned HTTP ${response.status}.`);
  return verifyV2Payload(entry, release, Buffer.from(await response.arrayBuffer()));
}

function verifyV2Payload(
  entry: OfficialPackageCatalogEntry, release: NonNullable<ReturnType<typeof selectedV2Release>>, bytes: Buffer,
) {
  if ('sha256:' + createHash('sha256').update(bytes).digest('hex') !== release.digest) {
    throw new PackError('PACK_LOCK_MISMATCH', `Catalog v2 payload bytes differ for '${entry.package_id}'.`);
  }
  const payload: unknown = JSON.parse(bytes.toString('utf8'));
  if (!isRecord(payload) || payload.package_format !== 'v2' || payload.package_id !== entry.package_id
    || payload.package_version !== release.version || payload.source_commit !== release.commit
    || typeof payload.source_repo !== 'string' || payload.source_repo !== entry.manifest?.source_repo
    || typeof payload.archive_sha256 !== 'string' || !sha256.test(payload.archive_sha256)
    || !isRecord(payload.content_lock) || typeof payload.content_lock.digest !== 'string' || !sha256.test(payload.content_lock.digest)) {
    throw new PackError('INVALID_MANIFEST', `Catalog v2 payload does not match the selected release for '${entry.package_id}'.`);
  }
  return { version: release.version, commit: release.commit, contentDigest: payload.content_lock.digest, archiveDigest: payload.archive_sha256 };
}

export function readOfficialV2Seed(
  entry: OfficialPackageCatalogEntry, seed: OfficialPackageCatalogEntry, runtimeRoot: string,
) {
  const release = selectedV2Release(entry);
  const local = selectedV2Release(seed);
  if (!release || !local || entry.visibility !== 'public' || seed.visibility !== 'public'
    || entry.package_id !== seed.package_id || release.version !== local.version || release.commit !== local.commit
    || release.path !== local.path || release.digest !== local.digest) return null;

  // Resolve relative to the physical runtime root, rejecting indirect seed paths.
  const root = fs.realpathSync(runtimeRoot);
  const seedFile = (relative: string) => {
    const file = path.join(root, 'opl', 'catalog-seed', relative);
    if (fs.realpathSync(file) !== file || !fs.lstatSync(file).isFile()) {
      throw new PackError('INVALID_MANIFEST', `Invalid Full v2 seed file for '${entry.package_id}'.`);
    }
    return file;
  };
  const payload = verifyV2Payload(entry, release, fs.readFileSync(seedFile(path.join('packages', release.path))));
  const archive = seedFile(path.join('archives', `${entry.package_id}-${release.version}.tar.gz`));
  if (sha256File(archive) !== payload.archiveDigest) {
    throw new PackError('PACK_LOCK_MISMATCH', `Full v2 seed archive digest differs for '${entry.package_id}'.`);
  }
  return { archive, release: payload };
}

function catalogSignal(timeout: number, signal?: AbortSignal): AbortSignal {
  const deadline = AbortSignal.timeout(timeout);
  return signal ? AbortSignal.any([deadline, signal]) : deadline;
}
