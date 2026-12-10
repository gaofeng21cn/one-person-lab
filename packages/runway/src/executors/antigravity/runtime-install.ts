import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs/promises';
import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import zlib from 'node:zlib';
import { acquireAdvisoryLock, isExecutableFile, KernelError } from '@opl/core';
import { RunwayError } from '../../errors.ts';
import { compareLooseSemver, readEnginePreferences } from '../engine-preferences.ts';
import { inspectEngineSlots, stageAndActivateEngineSlot } from '../engine-slots.ts';
import {
  DEFAULT_MIRROR_CONNECT_TIMEOUT_MS,
  fetchMirrorJson,
  fetchRuntimeMirrorManifest,
  streamVerifiedDownload,
  streamVerifiedDownloadFromSources,
} from '../runtime-mirror.ts';
import {
  agyRuntimeRoot,
  managedAgyBinary,
  observedAgyVersion,
  resolveAgyBinary,
  resolveAgyFromRuntime,
} from './binary.ts';

export type AgyInstallLockOptions = {
  readonly timeoutMs?: number;
  readonly signal?: AbortSignal;
  readonly fetchImpl?: typeof fetch;
  readonly forceManaged?: boolean;
  readonly checkUpdate?: boolean;
  readonly ignoreQuarantine?: boolean;
};

export interface StageAgyPayloadOptions {
  readonly preferOnlineOverSeed?: boolean;
}

interface FullAgySeedManifest {
  readonly schema: string;
  readonly version: string;
  readonly installation_owner: string;
  readonly archive: {
    readonly path: string;
    readonly sha256: string;
    readonly size_bytes: number;
    readonly platform?: string;
  };
}

interface ResolvedAgyOnlineCandidate {
  readonly version: string;
  readonly url: string;
  readonly sha256: string;
  readonly fallbackUpstreamUrl: string | null;
  readonly source: 'mirror' | 'upstream';
}

const BREW_CASK_API_URL = 'https://formulae.brew.sh/api/cask/antigravity-cli.json';
const DEFAULT_UPSTREAM_CASK_TIMEOUT_MS = 4_000;
const ALLOWED_UPSTREAM_HOSTS = new Set([
  'edgedl.me.gvt1.com',
  'dl.google.com',
  'storage.googleapis.com',
  'antigravity.google',
]);

async function withAgyInstallLock<T>(
  root: string,
  run: () => Promise<T>,
  options: AgyInstallLockOptions = {},
): Promise<T> {
  const timeoutMs = options.timeoutMs ?? 10 * 60_000;
  if (!Number.isFinite(timeoutMs) || timeoutMs < 0) {
    throw new RunwayError('INVALID_INPUT', 'Invalid Antigravity install lock timeout.');
  }
  await fs.mkdir(root, { recursive: true });
  const deadline = performance.now() + timeoutMs;
  const busy = () => new RunwayError(
    'AGY_INSTALL_BUSY',
    'Could not acquire the Antigravity installation lock.',
    { timeout_ms: timeoutMs },
  );
  for (;;) {
    if (options.signal?.aborted) throw busy();
    let lock;
    try {
      lock = acquireAdvisoryLock(path.join(root, 'agy-install.lock'), { preserveLiveHolder: true });
    } catch (error) {
      if (!(error instanceof KernelError) || error.code !== 'LOCK_CONTENTION') throw error;
      const remaining = deadline - performance.now();
      if (remaining <= 0) throw busy();
      try {
        await delay(Math.min(250, remaining), undefined, { signal: options.signal });
      } catch (waitErr) {
        if (options.signal?.aborted) throw busy();
        throw waitErr;
      }
      if (performance.now() >= deadline) throw busy();
      continue;
    }
    try {
      return await run();
    } finally {
      lock.release();
    }
  }
}

function sha256FileHex(filePath: string): string {
  return crypto.createHash('sha256').update(readFileSync(filePath)).digest('hex');
}

function findAgyBinaryInTree(rootDir: string): string | null {
  const targetNames =
    process.platform === 'win32'
      ? ['agy.exe', 'agy.cmd', 'agy', 'antigravity.exe', 'antigravity']
      : ['agy', 'antigravity'];
  const matches = new Array<string | null>(targetNames.length).fill(null);
  const queue = [rootDir];
  while (queue.length > 0) {
    const current = queue.shift()!;
    const entries = readdirSync(current, { withFileTypes: true });
    for (const entry of entries) {
      const fullPath = path.join(current, entry.name);
      if (entry.isSymbolicLink()) continue;
      const rank = targetNames.indexOf(entry.name);
      if (entry.isFile() && rank !== -1) {
        if (!matches[rank]) matches[rank] = fullPath;
        if (rank === 0) return fullPath;
      } else if (entry.isDirectory()) {
        queue.push(fullPath);
      }
    }
  }
  return matches.find((item) => item !== null) ?? null;
}

async function extractAgyArchiveOrBinary(
  sourceFile: string,
  extractDir: string,
  originalNameHint?: string,
): Promise<string> {
  await fs.mkdir(extractDir, { recursive: true });
  const lower = (originalNameHint ?? sourceFile).toLowerCase();

  if (lower.endsWith('.oplpack') || lower.endsWith('.tar.zst') || lower.endsWith('.tzst')) {
    const tarBytes = zlib.zstdDecompressSync(await fs.readFile(sourceFile));
    const tarTemp = path.join(extractDir, '.payload.tar');
    await fs.writeFile(tarTemp, tarBytes, { mode: 0o600 });
    const res = spawnSync('tar', ['-xf', tarTemp, '-C', extractDir], { encoding: 'utf8' });
    await fs.rm(tarTemp, { force: true });
    if (res.status !== 0) {
      throw new Error(`Failed to extract zstd archive: ${res.stderr?.trim() || 'tar exit ' + res.status}`);
    }
  } else if (lower.endsWith('.tar.gz') || lower.endsWith('.tgz')) {
    const res = spawnSync('tar', ['-xzf', sourceFile, '-C', extractDir], { encoding: 'utf8' });
    if (res.status !== 0) {
      throw new Error(`Failed to extract tar.gz archive: ${res.stderr?.trim() || 'tar exit ' + res.status}`);
    }
  } else if (lower.endsWith('.zip')) {
    const cmd = process.platform === 'win32' ? 'tar' : 'unzip';
    const args = process.platform === 'win32'
      ? ['-xf', sourceFile, '-C', extractDir]
      : ['-q', sourceFile, '-d', extractDir];
    const res = spawnSync(cmd, args, { encoding: 'utf8' });
    if (res.status !== 0) {
      throw new Error(`Failed to extract zip archive: ${res.stderr?.trim() || `${cmd} exit ${res.status}`}`);
    }
  } else {
    const binName = process.platform === 'win32' ? 'agy.exe' : 'agy';
    const targetBin = path.join(extractDir, binName);
    await fs.copyFile(sourceFile, targetBin);
    if (process.platform !== 'win32') {
      await fs.chmod(targetBin, 0o755);
    }
    return targetBin;
  }

  const innerManifestPath = path.join(extractDir, 'oplpack-manifest.json');
  if (existsSync(innerManifestPath)) {
    const innerManifest = JSON.parse(await fs.readFile(innerManifestPath, 'utf8')) as {
      agy_archive?: { path?: string; sha256?: string };
    };
    if (innerManifest.agy_archive?.path) {
      const nestedArchive = path.resolve(extractDir, innerManifest.agy_archive.path);
      if (!nestedArchive.startsWith(path.resolve(extractDir) + path.sep)) {
        throw new Error('Invalid nested archive path in oplpack.');
      }
      if (innerManifest.agy_archive.sha256 && sha256FileHex(nestedArchive) !== innerManifest.agy_archive.sha256) {
        throw new Error('Nested agy archive SHA-256 mismatch in oplpack.');
      }
      const nestedOut = path.join(extractDir, '_nested_agy');
      return extractAgyArchiveOrBinary(nestedArchive, nestedOut, nestedArchive);
    }
  }

  const found = findAgyBinaryInTree(extractDir);
  if (!found) {
    throw new Error('Extracted archive does not contain an agy executable.');
  }
  let finalBin = found;
  const baseName = path.basename(found);
  if (baseName === 'antigravity' || baseName === 'antigravity.exe') {
    const canonicalPath = path.join(
      path.dirname(found),
      baseName === 'antigravity.exe' ? 'agy.exe' : 'agy',
    );
    if (!existsSync(canonicalPath)) {
      await fs.rename(found, canonicalPath);
      finalBin = canonicalPath;
    }
  }
  if (process.platform !== 'win32') {
    await fs.chmod(finalBin, 0o755);
  }
  return finalBin;
}

function readFullAgySeed(fullRoot: string, platform: string): { archivePath: string; sha256: string; sizeBytes: number; version: string } | null {
  const root = realpathSync(fullRoot);
  const manifestPath = path.join(root, 'manifest', 'full-package-manifest.json');
  if (!existsSync(manifestPath)) return null;
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as { agy_offline_seed?: FullAgySeedManifest };
  const seed = manifest?.agy_offline_seed;
  if (!seed) return null;
  if (
    seed.schema !== 'opl_full_agy_offline_seed.v1'
    || seed.installation_owner !== 'one-person-lab'
    || typeof seed.version !== 'string'
    || !/^\d+\.\d+\.\d+/.test(seed.version)
  ) {
    throw new Error('Invalid Full Antigravity offline seed manifest.');
  }
  if (seed.archive?.platform && seed.archive.platform !== platform) {
    throw new Error(`Full Antigravity offline seed platform mismatch: expected ${platform}, got ${seed.archive.platform}.`);
  }
  const rel = seed.archive?.path ?? '';
  if (
    !rel.startsWith(`runtime-payloads/agy-cli/${seed.version}/`)
    || !/^[0-9a-f]{64}$/i.test(seed.archive?.sha256 ?? '')
    || !Number.isSafeInteger(seed.archive?.size_bytes)
    || seed.archive.size_bytes <= 0
  ) {
    throw new Error('Invalid Full Antigravity seed archive metadata.');
  }
  const archivePath = path.join(root, rel);
  if (!lstatSync(archivePath, { throwIfNoEntry: false })?.isFile() || !realpathSync(archivePath).startsWith(root + path.sep)) {
    throw new Error('Missing or invalid Full Antigravity seed archive path.');
  }
  return {
    archivePath,
    sha256: seed.archive.sha256.toLowerCase(),
    sizeBytes: seed.archive.size_bytes,
    version: seed.version,
  };
}

async function resolveUpstreamBrewAgy(
  platform: string,
  fetchImpl: typeof fetch,
  timeoutMs = 12_000,
): Promise<{ url: string; sha256: string; version: string }> {
  const cask = await fetchMirrorJson<{
    version?: string;
    url?: string;
    sha256?: string;
    variations?: Record<string, { url?: string; sha256?: string }>;
  }>(BREW_CASK_API_URL, { timeoutMs, fetchImpl });

  const rawVersion = String(cask?.version ?? '');
  const version = rawVersion.split(',')[0]?.trim() ?? '';
  if (!version) throw new Error('Could not resolve Antigravity version from upstream Cask metadata.');

  let candidateUrl = '';
  let candidateSha = '';
  if (platform === 'darwin-arm64') {
    candidateUrl = cask.url ?? '';
    candidateSha = cask.sha256 ?? '';
  } else if (platform === 'darwin-x64') {
    const intel = Object.entries(cask.variations ?? {}).find(([k]) => !k.startsWith('arm64_') && !k.includes('linux'))?.[1];
    candidateUrl = intel?.url ?? '';
    candidateSha = intel?.sha256 ?? '';
  } else if (platform === 'linux-x64') {
    candidateUrl = cask.variations?.x86_64_linux?.url ?? '';
    candidateSha = cask.variations?.x86_64_linux?.sha256 ?? '';
  } else if (platform === 'linux-arm64') {
    candidateUrl = cask.variations?.arm64_linux?.url ?? '';
    candidateSha = cask.variations?.arm64_linux?.sha256 ?? '';
  }

  if (!candidateUrl || !/^[0-9a-f]{64}$/i.test(candidateSha)) {
    throw new Error(`No verified upstream Antigravity archive available for platform ${platform}.`);
  }
  const parsed = new URL(candidateUrl);
  if (!ALLOWED_UPSTREAM_HOSTS.has(parsed.hostname.toLowerCase())) {
    throw new Error(`Untrusted Antigravity upstream host: ${parsed.hostname}`);
  }
  return { url: candidateUrl, sha256: candidateSha.toLowerCase(), version };
}

export async function resolveAgyArchiveNewestWins(
  platform: string,
  env: NodeJS.ProcessEnv = process.env,
  fetchImpl: typeof fetch = fetch,
): Promise<ResolvedAgyOnlineCandidate> {
  const mirrorTask = fetchRuntimeMirrorManifest(env, fetchImpl).then((mirrorResolved) => {
    const entry = mirrorResolved?.manifest.agy_cli?.platforms?.[platform];
    const ver = mirrorResolved?.manifest.agy_cli?.version?.trim() ?? '';
    if (!mirrorResolved || !entry || !ver || !/^[0-9a-f]{64}$/i.test(entry.sha256)) {
      return null;
    }
    const mirrorUrl = entry.url.startsWith('http')
      ? entry.url
      : `${mirrorResolved.mirrorBase}${entry.url.startsWith('/') ? '' : '/'}${entry.url}`;
    return {
      version: ver,
      url: mirrorUrl,
      sha256: entry.sha256.toLowerCase(),
      fallbackUpstreamUrl: entry.upstream_url ?? null,
      source: 'mirror' as const,
    };
  });

  const upstreamTask = resolveUpstreamBrewAgy(platform, fetchImpl, DEFAULT_UPSTREAM_CASK_TIMEOUT_MS).then((up) => ({
    version: up.version,
    url: up.url,
    sha256: up.sha256,
    fallbackUpstreamUrl: null,
    source: 'upstream' as const,
  }));

  const [mirrorSettled, upstreamSettled] = await Promise.allSettled([mirrorTask, upstreamTask]);
  const mirrorCandidate = mirrorSettled.status === 'fulfilled' ? mirrorSettled.value : null;
  const upstreamCandidate = upstreamSettled.status === 'fulfilled' ? upstreamSettled.value : null;

  if (mirrorCandidate && upstreamCandidate) {
    if (compareLooseSemver(upstreamCandidate.version, mirrorCandidate.version) > 0) {
      return upstreamCandidate;
    }
    return {
      ...mirrorCandidate,
      fallbackUpstreamUrl:
        mirrorCandidate.fallbackUpstreamUrl
        ?? (upstreamCandidate.sha256 === mirrorCandidate.sha256 ? upstreamCandidate.url : null),
    };
  }
  if (mirrorCandidate) return mirrorCandidate;
  if (upstreamCandidate) return upstreamCandidate;

  // Retry upstream Cask with standard timeout if both short probes failed.
  const retryUp = await resolveUpstreamBrewAgy(platform, fetchImpl, 12_000);
  return {
    version: retryUp.version,
    url: retryUp.url,
    sha256: retryUp.sha256,
    fallbackUpstreamUrl: null,
    source: 'upstream',
  };
}

export async function probeLatestAgyRelease(
  env: NodeJS.ProcessEnv = process.env,
  fetchImpl: typeof fetch = fetch,
  options: StageAgyPayloadOptions = {},
): Promise<{ readonly version: string; readonly source: 'bundled_seed' | 'mirror' | 'upstream' }> {
  const platform = `${process.platform}-${process.arch}`;
  const envSeedArchive = env.OPL_FIRST_RUN_AGY_ARCHIVE?.trim();
  if (envSeedArchive) {
    return { version: env.OPL_FIRST_RUN_AGY_VERSION?.trim() || 'seeded', source: 'bundled_seed' };
  }
  const fullRoot = env.OPL_FULL_RUNTIME_HOME?.trim();
  if (fullRoot && !options.preferOnlineOverSeed) {
    const seed = readFullAgySeed(fullRoot, platform);
    if (seed) return { version: seed.version, source: 'bundled_seed' };
  }
  const online = await resolveAgyArchiveNewestWins(platform, env, fetchImpl);
  return { version: online.version, source: online.source };
}

export async function stageAgyPayload(
  stage: string,
  env: NodeJS.ProcessEnv = process.env,
  fetchImpl: typeof fetch = fetch,
  options: StageAgyPayloadOptions = {},
): Promise<{ extractDir: string; binary: string; version: string; source: 'bundled_seed' | 'mirror' | 'upstream' }> {
  const platform = `${process.platform}-${process.arch}`;
  const extractDir = path.join(stage, 'extracted');

  // 1. Explicit first-run seed environment or Full runtime manifest seed (Seed-Once on empty slot)
  const envSeedArchive = env.OPL_FIRST_RUN_AGY_ARCHIVE?.trim();
  const envSeedSha = env.OPL_FIRST_RUN_AGY_SHA256?.trim()?.toLowerCase();
  const envSeedVersion = env.OPL_FIRST_RUN_AGY_VERSION?.trim();
  if (envSeedArchive) {
    if (!envSeedSha || !/^[0-9a-f]{64}$/.test(envSeedSha)) {
      throw new Error('OPL_FIRST_RUN_AGY_ARCHIVE requires a valid 64-char OPL_FIRST_RUN_AGY_SHA256.');
    }
    const stagedArchive = path.join(stage, path.basename(envSeedArchive));
    await fs.copyFile(envSeedArchive, stagedArchive);
    if (sha256FileHex(stagedArchive) !== envSeedSha) {
      throw new Error('First-run Antigravity offline seed SHA-256 mismatch.');
    }
    const binary = await extractAgyArchiveOrBinary(stagedArchive, extractDir, envSeedArchive);
    const version = observedAgyVersion(binary) ?? envSeedVersion ?? 'seeded';
    return { extractDir, binary, version, source: 'bundled_seed' };
  }

  const fullRoot = env.OPL_FULL_RUNTIME_HOME?.trim();
  const fullSeed = fullRoot && !options.preferOnlineOverSeed ? readFullAgySeed(fullRoot, platform) : null;
  if (fullSeed) {
    const stagedArchive = path.join(stage, path.basename(fullSeed.archivePath));
    await fs.copyFile(fullSeed.archivePath, stagedArchive);
    const stat = await fs.stat(stagedArchive);
    if (stat.size !== fullSeed.sizeBytes || sha256FileHex(stagedArchive) !== fullSeed.sha256) {
      throw new Error('Full Antigravity offline seed archive does not match the frozen manifest.');
    }
    const binary = await extractAgyArchiveOrBinary(stagedArchive, extractDir, fullSeed.archivePath);
    const version = observedAgyVersion(binary) ?? fullSeed.version;
    return { extractDir, binary, version, source: 'bundled_seed' };
  }

  // 2. Dual-source Newest-Wins (Mirror CDN vs Official Homebrew Cask)
  const selected = await resolveAgyArchiveNewestWins(platform, env, fetchImpl);
  const primaryExtName = path.posix.basename(new URL(selected.url).pathname) || 'agy.tar.gz';
  const primaryDest = path.join(stage, primaryExtName);

  if (selected.source === 'mirror' && selected.fallbackUpstreamUrl) {
    const res = await streamVerifiedDownloadFromSources({
      sources: [
        {
          url: selected.url,
          label: 'mirror',
          connectTimeoutMs: DEFAULT_MIRROR_CONNECT_TIMEOUT_MS,
        },
        {
          url: selected.fallbackUpstreamUrl,
          label: 'upstream',
          connectTimeoutMs: 15_000,
        },
      ],
      destination: primaryDest,
      expectedSha256: selected.sha256,
      fetchImpl,
    });
    const completedExtName = path.posix.basename(new URL(res.sourceUrl).pathname) || primaryExtName;
    const binary = await extractAgyArchiveOrBinary(primaryDest, extractDir, completedExtName);
    const version = observedAgyVersion(binary) ?? selected.version;
    return { extractDir, binary, version, source: res.sourceLabel };
  }

  try {
    await streamVerifiedDownload({
      url: selected.url,
      destination: primaryDest,
      expectedSha256: selected.sha256,
      connectTimeoutMs: selected.source === 'mirror' ? DEFAULT_MIRROR_CONNECT_TIMEOUT_MS : 15_000,
      fetchImpl,
    });
    const binary = await extractAgyArchiveOrBinary(primaryDest, extractDir, primaryExtName);
    const version = observedAgyVersion(binary) ?? selected.version;
    return { extractDir, binary, version, source: selected.source };
  } catch (primaryError) {
    if (selected.source !== 'mirror') throw primaryError;

    // Mirror download failed: fall back to the mirror's declared upstream_url or fresh Brew Cask upstream.
    let fallbackUrl = selected.fallbackUpstreamUrl;
    let fallbackSha = selected.sha256;
    let fallbackVersion = selected.version;
    if (!fallbackUrl) {
      const upstream = await resolveUpstreamBrewAgy(platform, fetchImpl);
      fallbackUrl = upstream.url;
      fallbackSha = upstream.sha256;
      fallbackVersion = upstream.version;
    }
    const fallbackExt = path.posix.basename(new URL(fallbackUrl).pathname) || 'agy.tar.gz';
    const fallbackDest = path.join(stage, `upstream-${fallbackExt}`);
    await streamVerifiedDownload({
      url: fallbackUrl,
      destination: fallbackDest,
      expectedSha256: fallbackSha,
      connectTimeoutMs: 15_000,
      fetchImpl,
    });
    const binary = await extractAgyArchiveOrBinary(fallbackDest, extractDir, fallbackExt);
    const version = observedAgyVersion(binary) ?? fallbackVersion;
    return { extractDir, binary, version, source: 'upstream' };
  }
}

async function publishGeneration(
  env: NodeJS.ProcessEnv,
  producePayload: (stage: string) => Promise<{ extractDir: string; binary: string; version: string; source: string }>,
) {
  const root = agyRuntimeRoot(env);
  const active = managedAgyBinary(env);
  const stagingRoot = path.join(root, 'staging');
  await fs.mkdir(stagingRoot, { recursive: true });
  const rootReal = await fs.realpath(root);
  if (!(await fs.realpath(stagingRoot)).startsWith(rootReal + path.sep)) {
    throw new Error('Antigravity runtime directory resolves outside the OPL runtime.');
  }

  const stage = await fs.mkdtemp(path.join(stagingRoot, '.prepare-agy-'));
  try {
    const payload = await producePayload(stage);
    if (!isExecutableFile(payload.binary)) {
      throw new Error('Staged Antigravity binary is not executable.');
    }
    // Pre-switch smoke verification: ensure `agy --version` succeeds in isolation before flipping symlink.
    const smokeVersion = observedAgyVersion(payload.binary);
    if (!smokeVersion) {
      throw new Error('Staged Antigravity binary failed pre-activation --version smoke check.');
    }
    const effectiveVersion = smokeVersion || payload.version;
    const relativeBinary = path.relative(payload.extractDir, payload.binary);
    const activated = await stageAndActivateEngineSlot({
      runtimeRoot: root,
      engineId: 'agy',
      version: effectiveVersion,
      sourceDir: payload.extractDir,
      binaryRelPath: relativeBinary,
      source: payload.source,
    });
    return {
      status: 'installed' as const,
      runtime_binary_path: activated.compatBinaryPath || active,
      version: effectiveVersion,
      slot_version: activated.version,
      previous_version: activated.previousVersion,
      source: payload.source,
    };
  } finally {
    await fs.rm(stage, { recursive: true, force: true });
  }
}

function configuredAgyRuntime(env: NodeJS.ProcessEnv, options: { forceManaged?: boolean } = {}) {
  const configured = env.OPL_AGY_BIN?.trim();
  const autoPinnedByDesktop =
    env.OPL_AGY_RUNTIME_SOURCE === 'opl_managed_current'
    || env.OPL_AGY_RUNTIME_SOURCE === 'opl_desktop_discovered';
  if (configured && !autoPinnedByDesktop) {
    if (path.resolve(configured) === managedAgyBinary(env)) {
      const entry = statSync(configured, { throwIfNoEntry: false });
      if (!entry || entry.isFile()) {
        return resolveAgyFromRuntime(env);
      }
    }
    return resolveAgyBinary(undefined, env);
  }
  if (!options.forceManaged && readEnginePreferences(env).engine_source === 'external') {
    return resolveAgyBinary(undefined, env, { sourceMode: 'external' });
  }
  // In Managed-First mode, ensureAgyRuntime targets the OPL-managed slot rather than
  // letting an external PATH binary shadow managed slot installation.
  return resolveAgyFromRuntime(env);
}

export async function ensureAgyRuntime(
  env: NodeJS.ProcessEnv = process.env,
  options: AgyInstallLockOptions = {},
) {
  const root = agyRuntimeRoot(env);
  return withAgyInstallLock(root, async () => {
    const existing = configuredAgyRuntime(env, { forceManaged: options.forceManaged });
    const currentVersion = existing && isExecutableFile(existing.path)
      ? observedAgyVersion(existing.path)
      : null;

    if (existing && isExecutableFile(existing.path)) {
      if (!options.checkUpdate || path.resolve(existing.path) !== managedAgyBinary(env)) {
        return {
          status: 'already_available' as const,
          runtime_binary_path: existing.path,
          version: currentVersion,
          source: existing.source,
        };
      }
    }

    const slotInspection = await inspectEngineSlots({ runtimeRoot: root, engineId: 'agy' });
    const hasExistingManagedSlot = Boolean(currentVersion || slotInspection.current_version);

    if (options.checkUpdate && currentVersion && existing) {
      const latest = await probeLatestAgyRelease(env, options.fetchImpl ?? fetch, {
        preferOnlineOverSeed: true,
      });
      if (!options.ignoreQuarantine && slotInspection.quarantined_versions.includes(latest.version)) {
        return {
          status: 'quarantined_skipped' as const,
          runtime_binary_path: existing.path,
          version: currentVersion,
          skipped_version: latest.version,
          source: existing.source,
        };
      }
      if (compareLooseSemver(latest.version, currentVersion) <= 0) {
        return {
          status: 'already_available' as const,
          runtime_binary_path: existing.path,
          version: currentVersion,
          source: existing.source,
        };
      }
    }

    return publishGeneration(env, (stage) => stageAgyPayload(stage, env, options.fetchImpl ?? fetch, {
      preferOnlineOverSeed: options.checkUpdate === true && hasExistingManagedSlot,
    }));
  }, options);
}

export async function importAgyRuntime(
  input: {
    readonly sourcePath: string;
    readonly expectedSha256?: string;
  },
  env: NodeJS.ProcessEnv = process.env,
  options: AgyInstallLockOptions = {},
) {
  const rawPath = input.sourcePath?.trim();
  if (!rawPath || !path.isAbsolute(rawPath)) {
    throw new RunwayError('INVALID_INPUT', 'Local Antigravity import requires an absolute file path.');
  }
  const stat = statSync(rawPath, { throwIfNoEntry: false });
  if (!stat?.isFile()) {
    throw new RunwayError('INVALID_INPUT', `Local Antigravity import file does not exist: ${rawPath}`);
  }
  if (input.expectedSha256 !== undefined) {
    const normalized = input.expectedSha256.trim().toLowerCase();
    if (!/^[0-9a-f]{64}$/.test(normalized)) {
      throw new RunwayError('INVALID_INPUT', 'expectedSha256 must be a 64-character lowercase hex digest.');
    }
    const actual = sha256FileHex(rawPath);
    if (actual !== normalized) {
      throw new RunwayError('INVALID_INPUT', `Imported Antigravity file SHA-256 mismatch (expected ${normalized}, got ${actual}).`);
    }
  }

  return withAgyInstallLock(agyRuntimeRoot(env), async () => {
    return publishGeneration(env, async (stage) => {
      const extractDir = path.join(stage, 'extracted');
      const binary = await extractAgyArchiveOrBinary(rawPath, extractDir, rawPath);
      const version = observedAgyVersion(binary) ?? 'imported';
      return { extractDir, binary, version, source: 'local_import' };
    });
  }, options);
}

export function readActiveAgyPath(env: NodeJS.ProcessEnv = process.env): string | null {
  try {
    const configured = env.OPL_AGY_BIN?.trim();
    if (configured && path.resolve(configured) === managedAgyBinary(env)) {
      const entry = statSync(configured, { throwIfNoEntry: false });
      if (!entry || entry.isFile()) {
        const runtimeBin = resolveAgyFromRuntime(env);
        return runtimeBin && isExecutableFile(runtimeBin.path) ? runtimeBin.path : null;
      }
    }
    const selected = resolveAgyBinary(undefined, env);
    return selected && isExecutableFile(selected.path) ? selected.path : null;
  } catch {
    return null;
  }
}
