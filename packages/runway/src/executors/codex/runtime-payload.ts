import fs from 'node:fs';
import path from 'node:path';
import { extractPackageSourceArchive, packageSourceArchiveDigest, resolveNpmTarball } from '@opl/pack';
import {
  DEFAULT_MIRROR_CONNECT_TIMEOUT_MS,
  fetchMirrorJson,
  resolveRuntimeMirrorBaseUrl,
  streamVerifiedDownload,
} from '../runtime-mirror.ts';

const codexPackage = '@openai/codex';
const targets: Record<string, string> = {
  'darwin-arm64': 'aarch64-apple-darwin',
  'darwin-x64': 'x86_64-apple-darwin',
  'linux-arm64': 'aarch64-unknown-linux-musl',
  'linux-x64': 'x86_64-unknown-linux-musl',
  'win32-arm64': 'aarch64-pc-windows-msvc',
  'win32-x64': 'x86_64-pc-windows-msvc',
};
const stableVersion = /^\d+\.\d+\.\d+$/;
const codexTarballAssetRe = /^codex-\d+\.\d+\.\d+(?:-(?:darwin|linux|win32)-(?:arm64|x64))?\.tgz$/;

interface SeedArchive {
  path: string;
  size_bytes: number;
  sha256: string;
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

async function resolveCodexTarballMirrorFirst(
  version: string | undefined,
  env: NodeJS.ProcessEnv,
  fetchImpl: typeof fetch = fetch,
): Promise<{ version: string; tarballUrl: string; integrity: string; mirrorTarballUrl: string | null }> {
  const mirrorBase = resolveRuntimeMirrorBaseUrl(env);
  if (mirrorBase) {
    try {
      const selector = version ?? 'latest';
      const meta = await fetchMirrorJson<{
        version?: string;
        dist?: { tarball?: string; integrity?: string };
      }>(`${mirrorBase}/runtime-deps/npm/@openai/codex/${selector}`, {
        timeoutMs: DEFAULT_MIRROR_CONNECT_TIMEOUT_MS,
        fetchImpl,
      });
      const resolvedVersion = meta?.version ?? '';
      const tarballUrl = meta?.dist?.tarball ?? '';
      const integrity = meta?.dist?.integrity ?? '';
      const parsed = tarballUrl ? new URL(tarballUrl) : null;
      const assetName = parsed ? path.posix.basename(parsed.pathname) : '';
      if (
        resolvedVersion
        && parsed?.origin === 'https://registry.npmjs.org'
        && codexTarballAssetRe.test(assetName)
        && /^sha512-[A-Za-z0-9+/]+=*$/.test(integrity)
      ) {
        return {
          version: resolvedVersion,
          tarballUrl,
          integrity,
          mirrorTarballUrl: `${mirrorBase}/runtime-deps/codex/${assetName}`,
        };
      }
    } catch {
      // Fall back to official npm registry below.
    }
  }

  const resolved = await resolveNpmTarball({ packageName: codexPackage, version, signal: AbortSignal.timeout(60_000) });
  const url = new URL(resolved.tarball_url);
  if (url.origin !== 'https://registry.npmjs.org' || !/^sha512-[A-Za-z0-9+/]+=*$/.test(resolved.integrity ?? '')) {
    throw new Error('Invalid official Codex npm archive source or integrity.');
  }
  const assetName = path.posix.basename(url.pathname);
  return {
    version: resolved.version,
    tarballUrl: resolved.tarball_url,
    integrity: resolved.integrity!,
    mirrorTarballUrl: mirrorBase && codexTarballAssetRe.test(assetName)
      ? `${mirrorBase}/runtime-deps/codex/${assetName}`
      : null,
  };
}

export async function downloadCodexNpmArchive(
  destination: string,
  version: string | undefined,
  env: NodeJS.ProcessEnv = process.env,
  fetchImpl: typeof fetch = fetch,
): Promise<string> {
  const resolved = await resolveCodexTarballMirrorFirst(version, env, fetchImpl);
  if (resolved.mirrorTarballUrl) {
    try {
      await streamVerifiedDownload({
        url: resolved.mirrorTarballUrl,
        destination,
        expectedSha512Integrity: resolved.integrity,
        connectTimeoutMs: DEFAULT_MIRROR_CONNECT_TIMEOUT_MS,
        fetchImpl,
      });
      return resolved.version;
    } catch {
      // Mirror download failed; fall back cleanly to upstream npm tarball.
    }
  }

  await streamVerifiedDownload({
    url: resolved.tarballUrl,
    destination,
    expectedSha512Integrity: resolved.integrity,
    connectTimeoutMs: 20_000,
    redirect: 'error',
    fetchImpl,
  });
  return resolved.version;
}

export async function stageCodexPayload(
  stage: string,
  env: NodeJS.ProcessEnv,
  fetchImpl: typeof fetch = fetch,
) {
  const platform = `${process.platform}-${process.arch}`;
  const target = targets[platform];
  if (!target) throw new Error(`Unsupported Codex runtime platform: ${platform}.`);
  const firstRunPkg = env.OPL_FIRST_RUN_CODEX_PACKAGE_TARBALL?.trim();
  const firstRunPlat = env.OPL_FIRST_RUN_CODEX_PLATFORM_PACKAGE_TARBALL?.trim();
  const fullRoot = env.OPL_FULL_RUNTIME_HOME?.trim();
  const seed = !firstRunPkg && fullRoot ? readFullSeed(fullRoot) : null;
  const rootArchive = path.join(stage, 'package.tgz');
  const platformArchive = path.join(stage, 'platform.tgz');

  let version: string;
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
    version = seed ? seed.version : await downloadCodexNpmArchive(rootArchive, undefined, env, fetchImpl);
    if (!stableVersion.test(version)) throw new Error('Official Codex root version must be stable.');
    if (seed) copyFullArchive(seed, 'package', rootArchive);
    const rootDir = path.join(stage, 'root-package');
    extractPackageSourceArchive(rootArchive, rootDir, { expectedRoot: 'package', strip: 1 });
    const rootManifest = JSON.parse(fs.readFileSync(path.join(rootDir, 'package.json'), 'utf8'));
    const platformVersion = `${version}-${platform}`;
    if (rootManifest?.name !== codexPackage || rootManifest.version !== version
      || rootManifest.optionalDependencies?.[`${codexPackage}-${platform}`] !== `npm:${codexPackage}@${platformVersion}`) {
      throw new Error('Codex root Package does not declare the expected platform dependency.');
    }
    if (seed) copyFullArchive(seed, 'platform', platformArchive);
    else await downloadCodexNpmArchive(platformArchive, platformVersion, env, fetchImpl);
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
  return { vendorRoot, binary, version };
}
