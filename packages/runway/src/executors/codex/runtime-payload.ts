import fs from 'node:fs';
import path from 'node:path';
import { extractPackageSourceArchive, packageSourceArchiveDigest, resolveNpmTarball } from '@opl/pack';
import { compareLooseSemver } from '../engine-preferences.ts';
import {
  DEFAULT_MIRROR_CONNECT_TIMEOUT_MS,
  fetchMirrorJson,
  resolveRuntimeMirrorBaseUrls,
  streamVerifiedDownload,
  streamVerifiedDownloadFromSources,
} from '../runtime-mirror.ts';

const codexPackage = '@openai/codex';
const NPM_REGISTRY_ORIGIN = 'https://registry.npmjs.org';
const DEFAULT_UPSTREAM_METADATA_TIMEOUT_MS = 4_000;

const targets: Record<string, string> = {
  'darwin-arm64': 'aarch64-apple-darwin',
  'darwin-x64': 'x86_64-apple-darwin',
  'linux-arm64': 'aarch64-unknown-linux-musl',
  'linux-x64': 'x86_64-unknown-linux-musl',
  'win32-arm64': 'aarch64-pc-windows-msvc',
  'win32-x64': 'x86_64-pc-windows-msvc',
};
const stableVersion = /^\d+\.\d+\.\d+$/;
const codexPackageVersion = /^\d+\.\d+\.\d+(?:-(?:darwin|linux|win32)-(?:arm64|x64))?$/;
const codexTarballAssetRe = /^codex-\d+\.\d+\.\d+(?:-(?:darwin|linux|win32)-(?:arm64|x64))?\.tgz$/;

interface SeedArchive {
  path: string;
  size_bytes: number;
  sha256: string;
}

export interface ResolvedCodexTarball {
  readonly version: string;
  readonly tarballUrl: string;
  readonly integrity: string;
  readonly mirrorTarballUrl: string | null;
  readonly preferredSource: 'mirror' | 'upstream';
}

export interface StageCodexPayloadOptions {
  readonly preferOnlineOverSeed?: boolean;
}

function readFullSeed(fullRoot: string) {
  const root = fs.realpathSync(fullRoot);
  const manifest = JSON.parse(fs.readFileSync(path.join(root, 'manifest', 'full-package-manifest.json'), 'utf8'));
  const seed = manifest?.codex_offline_seed;
  if (seed?.schema !== 'opl_full_codex_offline_seed.v1' || seed.installation_owner !== 'one-person-lab'
    || typeof seed.version !== 'string' || !stableVersion.test(seed.version)) {
    throw new Error('Full runtime is missing its verified Codex offline seed.');
  }
  return { root, version: seed.version as string, archives: seed.archives as Record<string, SeedArchive> };
}

function copyFullArchive(seed: ReturnType<typeof readFullSeed>, kind: 'package' | 'platform', destination: string) {
  const archive = seed.archives?.[kind];
  const relativePath = `runtime-payloads/codex-cli/${seed.version}/${kind}.tgz`;
  if (archive?.path !== relativePath || !/^[a-f0-9]{64}$/.test(archive.sha256)
    || !Number.isSafeInteger(archive.size_bytes) || archive.size_bytes <= 0) {
    throw new Error(`Invalid Full Codex ${kind} archive identity.`);
  }
  const source = path.join(seed.root, relativePath);
  if (!fs.lstatSync(source).isFile() || !fs.realpathSync(source).startsWith(seed.root + path.sep)) {
    throw new Error(`Invalid Full Codex ${kind} archive path.`);
  }
  fs.copyFileSync(source, destination, fs.constants.COPYFILE_EXCL);
  if (fs.statSync(destination).size !== archive.size_bytes
    || packageSourceArchiveDigest(destination) !== `sha256:${archive.sha256}`) {
    throw new Error(`Full Codex ${kind} archive does not match the frozen manifest.`);
  }
}

function validateNpmMeta(
  meta: { version?: string; dist?: { tarball?: string; integrity?: string } } | null | undefined,
  mirrorBase: string | null,
  preferredSource: 'mirror' | 'upstream',
): ResolvedCodexTarball | null {
  const resolvedVersion = meta?.version ?? '';
  const tarballUrl = meta?.dist?.tarball ?? '';
  const integrity = meta?.dist?.integrity ?? '';
  if (!resolvedVersion || !codexPackageVersion.test(resolvedVersion) || !tarballUrl) return null;
  let parsed: URL;
  try {
    parsed = new URL(tarballUrl);
  } catch {
    return null;
  }
  const assetName = path.posix.basename(parsed.pathname);
  if (
    parsed.origin !== NPM_REGISTRY_ORIGIN
    || !codexTarballAssetRe.test(assetName)
    || assetName !== `codex-${resolvedVersion}.tgz`
    || !/^sha512-[A-Za-z0-9+/]+=*$/.test(integrity)
  ) {
    return null;
  }
  return {
    version: resolvedVersion,
    tarballUrl,
    integrity,
    mirrorTarballUrl:
      preferredSource === 'mirror' && mirrorBase
        ? `${mirrorBase}/runtime-deps/codex/${assetName}`
        : null,
    preferredSource,
  };
}

async function fetchOfficialNpmTarball(
  version: string | undefined,
  mirrorBase: string | null,
  fetchImpl: typeof fetch,
  timeoutMs: number,
): Promise<ResolvedCodexTarball> {
  const selector = version ?? 'latest';
  if (fetchImpl !== fetch) {
    const meta = await fetchMirrorJson<{
      version?: string;
      dist?: { tarball?: string; integrity?: string };
    }>(`${NPM_REGISTRY_ORIGIN}/%40openai%2Fcodex/${encodeURIComponent(selector)}`, {
      timeoutMs,
      fetchImpl,
    });
    const validated = validateNpmMeta(meta, mirrorBase, 'upstream');
    if (!validated) {
      throw new Error('Invalid official Codex npm archive source or integrity.');
    }
    return validated;
  }

  try {
    const meta = await fetchMirrorJson<{
      version?: string;
      dist?: { tarball?: string; integrity?: string };
    }>(`${NPM_REGISTRY_ORIGIN}/%40openai%2Fcodex/${encodeURIComponent(selector)}`, {
      timeoutMs,
      fetchImpl,
    });
    const validated = validateNpmMeta(meta, mirrorBase, 'upstream');
    if (validated) return validated;
  } catch {
    // Fall back to @opl/pack npm resolver if direct JSON endpoint failed.
  }

  const resolved = await resolveNpmTarball({
    packageName: codexPackage,
    version,
    signal: AbortSignal.timeout(Math.max(timeoutMs, 15_000)),
  });
  const validated = validateNpmMeta(
    {
      version: resolved.version,
      dist: { tarball: resolved.tarball_url, integrity: resolved.integrity ?? '' },
    },
    mirrorBase,
    'upstream',
  );
  if (!validated) {
    throw new Error('Invalid official Codex npm archive source or integrity.');
  }
  return validated;
}

export async function resolveCodexTarballNewestWins(
  version: string | undefined,
  env: NodeJS.ProcessEnv,
  fetchImpl: typeof fetch = fetch,
): Promise<ResolvedCodexTarball> {
  const mirrorBases = resolveRuntimeMirrorBaseUrls(env);
  const mirrorBase = mirrorBases[0] ?? null;
  const selector = version ?? 'latest';

  if (mirrorBases.length === 0) {
    return fetchOfficialNpmTarball(version, null, fetchImpl, 15_000);
  }

  const fetchMirrorMeta = async (base: string, signal?: AbortSignal) => {
    const meta = await fetchMirrorJson<{
      version?: string;
      dist?: { tarball?: string; integrity?: string };
    }>(`${base}/runtime-deps/npm/@openai/codex/${selector}`, {
      timeoutMs: DEFAULT_MIRROR_CONNECT_TIMEOUT_MS,
      fetchImpl,
      signal,
    });
    const validated = validateNpmMeta(meta, base, 'mirror');
    if (!validated) throw new Error(`Invalid Codex mirror metadata from ${base}`);
    return validated;
  };

  const mirrorPromise = (async () => {
    if (mirrorBases.length === 1) {
      return fetchMirrorMeta(mirrorBases[0]!);
    }
    if (fetchImpl === fetch) {
      const raceController = new AbortController();
      try {
        return await Promise.any(mirrorBases.map((base) => fetchMirrorMeta(base, raceController.signal)));
      } finally {
        raceController.abort();
      }
    }
    let lastError: unknown;
    for (const base of mirrorBases) {
      try {
        return await fetchMirrorMeta(base);
      } catch (error) {
        lastError = error;
      }
    }
    throw lastError instanceof Error ? lastError : new Error('Failed to fetch Codex mirror metadata.');
  })();

  // When resolving a pinned platform version (e.g. 0.174.0-darwin-arm64), we already picked the
  // winning version; only race upstream on unpinned ('latest') or if mirror fails.
  if (version && version !== 'latest') {
    try {
      const mirrorExact = await mirrorPromise;
      if (mirrorExact) return mirrorExact;
    } catch {
      // Fall back to official npm below.
    }
    return fetchOfficialNpmTarball(version, mirrorBase, fetchImpl, 15_000);
  }

  const upstreamPromise = fetchOfficialNpmTarball(
    version,
    mirrorBase,
    fetchImpl,
    DEFAULT_UPSTREAM_METADATA_TIMEOUT_MS,
  );

  const [mirrorSettled, upstreamSettled] = await Promise.allSettled([mirrorPromise, upstreamPromise]);
  const mirrorCandidate = mirrorSettled.status === 'fulfilled' ? mirrorSettled.value : null;
  const upstreamCandidate = upstreamSettled.status === 'fulfilled' ? upstreamSettled.value : null;

  if (mirrorCandidate && upstreamCandidate) {
    // Newest SemVer wins; on equal SemVer, prefer edge mirror for low-latency CDN acceleration.
    if (compareLooseSemver(upstreamCandidate.version, mirrorCandidate.version) > 0) {
      return upstreamCandidate;
    }
    return mirrorCandidate;
  }
  if (mirrorCandidate) return mirrorCandidate;
  if (upstreamCandidate) return upstreamCandidate;

  // Last-chance retry against official npm with standard connect budget.
  return fetchOfficialNpmTarball(version, mirrorBase, fetchImpl, 15_000);
}

export async function probeLatestCodexRelease(
  env: NodeJS.ProcessEnv = process.env,
  fetchImpl: typeof fetch = fetch,
  options: StageCodexPayloadOptions = {},
): Promise<{ readonly version: string; readonly source: 'bundled_seed' | 'mirror' | 'upstream' }> {
  const firstRunPkg = env.OPL_FIRST_RUN_CODEX_PACKAGE_TARBALL?.trim();
  const fullRoot = env.OPL_FULL_RUNTIME_HOME?.trim();
  if (!firstRunPkg && fullRoot && !options.preferOnlineOverSeed) {
    const seed = readFullSeed(fullRoot);
    return { version: seed.version, source: 'bundled_seed' };
  }
  const resolved = await resolveCodexTarballNewestWins(undefined, env, fetchImpl);
  return { version: resolved.version, source: resolved.preferredSource };
}

export async function downloadCodexNpmArchive(
  destination: string,
  version: string | undefined,
  env: NodeJS.ProcessEnv = process.env,
  fetchImpl: typeof fetch = fetch,
): Promise<{ version: string; source: 'mirror' | 'upstream' }> {
  const resolved = await resolveCodexTarballNewestWins(version, env, fetchImpl);
  if (resolved.mirrorTarballUrl) {
    const result = await streamVerifiedDownloadFromSources({
      sources: [
        {
          url: resolved.mirrorTarballUrl,
          label: 'mirror',
          connectTimeoutMs: DEFAULT_MIRROR_CONNECT_TIMEOUT_MS,
        },
        {
          url: resolved.tarballUrl,
          label: 'upstream',
          connectTimeoutMs: 20_000,
          redirect: 'error',
        },
      ],
      destination,
      expectedSha512Integrity: resolved.integrity,
      fetchImpl,
    });
    return { version: resolved.version, source: result.sourceLabel };
  }

  await streamVerifiedDownload({
    url: resolved.tarballUrl,
    destination,
    expectedSha512Integrity: resolved.integrity,
    connectTimeoutMs: 20_000,
    redirect: 'error',
    fetchImpl,
  });
  return { version: resolved.version, source: 'upstream' };
}

export async function stageCodexPayload(
  stage: string,
  env: NodeJS.ProcessEnv,
  fetchImpl: typeof fetch = fetch,
  options: StageCodexPayloadOptions = {},
) {
  const platform = `${process.platform}-${process.arch}`;
  const target = targets[platform];
  if (!target) throw new Error(`Unsupported Codex runtime platform: ${platform}.`);
  const firstRunPkg = env.OPL_FIRST_RUN_CODEX_PACKAGE_TARBALL?.trim();
  const firstRunPlat = env.OPL_FIRST_RUN_CODEX_PLATFORM_PACKAGE_TARBALL?.trim();
  const fullRoot = env.OPL_FULL_RUNTIME_HOME?.trim();
  const seed = !firstRunPkg && fullRoot && !options.preferOnlineOverSeed ? readFullSeed(fullRoot) : null;
  const rootArchive = path.join(stage, 'package.tgz');
  const platformArchive = path.join(stage, 'platform.tgz');

  let version: string;
  let source: 'bundled_seed' | 'mirror' | 'upstream' = 'bundled_seed';
  if (firstRunPkg && firstRunPlat) {
    fs.copyFileSync(firstRunPkg, rootArchive, fs.constants.COPYFILE_EXCL);
    fs.copyFileSync(firstRunPlat, platformArchive, fs.constants.COPYFILE_EXCL);
    const rootPreviewDir = path.join(stage, 'root-package');
    extractPackageSourceArchive(rootArchive, rootPreviewDir, { expectedRoot: 'package', strip: 1 });
    const rootManifest = JSON.parse(fs.readFileSync(path.join(rootPreviewDir, 'package.json'), 'utf8'));
    version = String(rootManifest?.version ?? '');
    if (!stableVersion.test(version)) throw new Error('Official Codex root version must be stable.');
    const platformVersion = `${version}-${platform}`;
    if (rootManifest?.name !== codexPackage
      || rootManifest.optionalDependencies?.[`${codexPackage}-${platform}`] !== `npm:${codexPackage}@${platformVersion}`) {
      throw new Error('Codex root Package does not declare the expected platform dependency.');
    }
  } else {
    if (seed) {
      version = seed.version;
      source = 'bundled_seed';
      copyFullArchive(seed, 'package', rootArchive);
    } else {
      const downloadedRoot = await downloadCodexNpmArchive(rootArchive, undefined, env, fetchImpl);
      version = downloadedRoot.version;
      source = downloadedRoot.source;
    }
    if (!stableVersion.test(version)) throw new Error('Official Codex root version must be stable.');
    const rootDir = path.join(stage, 'root-package');
    extractPackageSourceArchive(rootArchive, rootDir, { expectedRoot: 'package', strip: 1 });
    const rootManifest = JSON.parse(fs.readFileSync(path.join(rootDir, 'package.json'), 'utf8'));
    const platformVersion = `${version}-${platform}`;
    if (rootManifest?.name !== codexPackage || rootManifest.version !== version
      || rootManifest.optionalDependencies?.[`${codexPackage}-${platform}`] !== `npm:${codexPackage}@${platformVersion}`) {
      throw new Error('Codex root Package does not declare the expected platform dependency.');
    }
    if (seed) {
      copyFullArchive(seed, 'platform', platformArchive);
    } else {
      await downloadCodexNpmArchive(platformArchive, platformVersion, env, fetchImpl);
    }
  }

  const platformDir = path.join(stage, 'platform-package');
  extractPackageSourceArchive(platformArchive, platformDir, { expectedRoot: 'package', strip: 1 });
  const platformManifest = JSON.parse(fs.readFileSync(path.join(platformDir, 'package.json'), 'utf8'));
  const platformVersion = `${version}-${platform}`;
  if (platformManifest?.name !== codexPackage || platformManifest.version !== platformVersion) {
    throw new Error('Codex platform Package identity does not match the root Package.');
  }
  const vendorRoot = path.join(platformDir, 'vendor', target);
  const filename = process.platform === 'win32' ? 'codex.exe' : 'codex';
  const binary = ['bin', 'codex'].map(dir => path.join(vendorRoot, dir, filename))
    .find(candidate => fs.statSync(candidate, { throwIfNoEntry: false })?.isFile());
  if (!binary) throw new Error('Codex platform Package does not contain its native executable.');
  return { vendorRoot, binary, version, source };
}
