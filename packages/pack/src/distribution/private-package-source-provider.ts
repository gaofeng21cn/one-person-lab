import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { packageRegistryNamespace } from './registry-client.ts';

const supportedHandles = new Set([
  'env:OPL_GITHUB_PACKAGES_TOKEN',
  'provider:github_packages:docker',
  'provider:github_packages:gh-cli',
  'provider:github_packages:ghcr',
]);

const CREDENTIAL_CACHE_TTL_MS = 30_000;

interface SelectedCredential {
  readonly username: string;
  readonly token: string;
}

const credentialCache = new Map<string, { readonly expiresAt: number; readonly value: SelectedCredential | null }>();
const inFlightCredentials = new Map<string, Promise<SelectedCredential | null>>();

export function clearPrivatePackageCredentialCache(): void {
  credentialCache.clear();
  inFlightCredentials.clear();
}

export function isPrivatePackageSourceHandle(handle: unknown): handle is string {
  return typeof handle === 'string' && supportedHandles.has(handle);
}

function credentialCacheKey(handle: string): string {
  const home = process.env.HOME?.trim() || '';
  const dockerCfg = process.env.DOCKER_CONFIG?.trim() || '';
  const pathKey = process.env.PATH?.trim() || '';
  return `${handle}::${home}::${dockerCfg}::${pathKey}`;
}

function helperOutputSync(binary: string, args: string[], input?: string): string {
  const result = spawnSync(binary, args, { input, encoding: 'utf8', timeout: 5_000, maxBuffer: 64 * 1024 });
  return result.status === 0 ? result.stdout.trim() : '';
}

function helperOutputAsync(binary: string, args: string[], input?: string): Promise<string> {
  return new Promise((resolve) => {
    const maxBytes = 64 * 1024;
    let stdout = '';
    let stdoutBytes = 0;
    let settled = false;
    let timedOut = false;
    let killTimer: NodeJS.Timeout | null = null;

    const child = spawn(binary, args, {
      stdio: [input !== undefined ? 'pipe' : 'ignore', 'pipe', 'ignore'],
    });

    const finish = (value: string) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeoutTimer);
      if (killTimer) clearTimeout(killTimer);
      resolve(value);
    };

    const timeoutTimer = setTimeout(() => {
      timedOut = true;
      try {
        child.kill('SIGTERM');
      } catch {
        // ignore
      }
      killTimer = setTimeout(() => {
        try {
          child.kill('SIGKILL');
        } catch {
          // ignore
        }
      }, 500);
      killTimer.unref?.();
    }, 5_000);
    timeoutTimer.unref?.();

    child.stdout?.on('data', (chunk: Buffer) => {
      if (stdoutBytes >= maxBytes) return;
      const slice = chunk.subarray(0, maxBytes - stdoutBytes);
      stdoutBytes += slice.length;
      stdout += slice.toString('utf8');
    });
    child.once('error', () => finish(''));
    child.once('close', (code) => {
      finish(!timedOut && code === 0 ? stdout.trim() : '');
    });

    if (input !== undefined && child.stdin) {
      child.stdin.on('error', () => {});
      child.stdin.end(input);
    }
  });
}

function credential(user: unknown, secret: unknown): SelectedCredential | null {
  if (typeof user !== 'string' || typeof secret !== 'string' ||
      !user.trim() || !secret.trim() || /[:\r\n\0]/.test(user) || /[\r\n\0]/.test(secret)) return null;
  return { username: user.trim(), token: secret.trim() };
}

function dockerCredentialSync(): SelectedCredential | null {
  try {
    const home = process.env.HOME?.trim() || os.homedir();
    const configPath = path.join(process.env.DOCKER_CONFIG?.trim() || path.join(home, '.docker'), 'config.json');
    const config = JSON.parse(fs.readFileSync(configPath, 'utf8'));
    const helper = config.credHelpers?.['ghcr.io'] ?? config.credsStore;
    if (typeof helper !== 'string' || !/^[a-zA-Z0-9_-]+$/.test(helper)) return null;
    const result = JSON.parse(helperOutputSync(`docker-credential-${helper}`, ['get'], 'ghcr.io\n'));
    return credential(result.Username, result.Secret);
  } catch {
    return null;
  }
}

async function dockerCredentialAsync(): Promise<SelectedCredential | null> {
  try {
    const home = process.env.HOME?.trim() || os.homedir();
    const configPath = path.join(process.env.DOCKER_CONFIG?.trim() || path.join(home, '.docker'), 'config.json');
    const config = JSON.parse(await fsp.readFile(configPath, 'utf8'));
    const helper = config.credHelpers?.['ghcr.io'] ?? config.credsStore;
    if (typeof helper !== 'string' || !/^[a-zA-Z0-9_-]+$/.test(helper)) return null;
    const raw = await helperOutputAsync(`docker-credential-${helper}`, ['get'], 'ghcr.io\n');
    if (!raw) return null;
    const result = JSON.parse(raw);
    return credential(result.Username, result.Secret);
  } catch {
    return null;
  }
}

function ghCredentialSync(): SelectedCredential | null {
  return credential('x-access-token', helperOutputSync('gh', ['auth', 'token', '--hostname', 'github.com']));
}

async function ghCredentialAsync(): Promise<SelectedCredential | null> {
  const tok = await helperOutputAsync('gh', ['auth', 'token', '--hostname', 'github.com']);
  return credential('x-access-token', tok);
}

function selectedCredentialSync(handle: string): SelectedCredential | null {
  if (handle === 'env:OPL_GITHUB_PACKAGES_TOKEN') {
    return credential(process.env.OPL_GITHUB_USERNAME?.trim() || 'x-access-token', process.env.OPL_GITHUB_PACKAGES_TOKEN);
  }
  const key = credentialCacheKey(handle);
  const cached = credentialCache.get(key);
  if (cached && Date.now() < cached.expiresAt) {
    return cached.value;
  }
  let resolved: SelectedCredential | null = null;
  switch (handle) {
    case 'provider:github_packages:docker':
      resolved = dockerCredentialSync();
      break;
    case 'provider:github_packages:gh-cli':
      resolved = ghCredentialSync();
      break;
    case 'provider:github_packages:ghcr':
      resolved = dockerCredentialSync() ?? ghCredentialSync();
      break;
    default:
      return null;
  }
  credentialCache.set(key, { expiresAt: Date.now() + CREDENTIAL_CACHE_TTL_MS, value: resolved });
  return resolved;
}

async function selectedCredentialAsync(handle: string): Promise<SelectedCredential | null> {
  if (handle === 'env:OPL_GITHUB_PACKAGES_TOKEN') {
    return credential(process.env.OPL_GITHUB_USERNAME?.trim() || 'x-access-token', process.env.OPL_GITHUB_PACKAGES_TOKEN);
  }
  const key = credentialCacheKey(handle);
  const cached = credentialCache.get(key);
  if (cached && Date.now() < cached.expiresAt) {
    return cached.value;
  }
  const existingFlight = inFlightCredentials.get(key);
  if (existingFlight) {
    return existingFlight;
  }

  const flight = (async (): Promise<SelectedCredential | null> => {
    switch (handle) {
      case 'provider:github_packages:docker':
        return dockerCredentialAsync();
      case 'provider:github_packages:gh-cli':
        return ghCredentialAsync();
      case 'provider:github_packages:ghcr':
        return (await dockerCredentialAsync()) ?? (await ghCredentialAsync());
      default:
        return null;
    }
  })().then((resolved) => {
    credentialCache.set(key, { expiresAt: Date.now() + CREDENTIAL_CACHE_TTL_MS, value: resolved });
    return resolved;
  }).finally(() => {
    if (inFlightCredentials.get(key) === flight) {
      inFlightCredentials.delete(key);
    }
  });

  inFlightCredentials.set(key, flight);
  return flight;
}

export function resolvePrivatePackageAuthHeader(handle: string | null): string | null {
  if (!isPrivatePackageSourceHandle(handle)) return null;
  const selected = selectedCredentialSync(handle);
  if (!selected) return null;
  const auth = Buffer.from(`${selected.username}:${selected.token}`, 'utf8').toString('base64');
  return `Basic ${auth}`;
}

export async function resolvePrivatePackageAuthHeaderAsync(handle: string | null): Promise<string | null> {
  if (!isPrivatePackageSourceHandle(handle)) return null;
  const selected = await selectedCredentialAsync(handle);
  if (!selected) return null;
  const auth = Buffer.from(`${selected.username}:${selected.token}`, 'utf8').toString('base64');
  return `Basic ${auth}`;
}

export function preparePrivatePackageSourceCredential(handle: string | null, registryConfigRoot?: string) {
  if (!isPrivatePackageSourceHandle(handle)) return 'source_not_configured';
  const selected = selectedCredentialSync(handle);
  if (!selected) return 'credential_unavailable';
  if (registryConfigRoot !== undefined) {
    const dir = fs.lstatSync(registryConfigRoot);
    if (!dir.isDirectory() || (process.platform !== 'win32' && (dir.mode & 0o077) !== 0)) {
      throw new Error('Private registry configuration requires an owner-only directory.');
    }
    const auth = Buffer.from(`${selected.username}:${selected.token}`, 'utf8').toString('base64');
    fs.writeFileSync(path.join(registryConfigRoot, 'config.json'), JSON.stringify({ auths: { 'ghcr.io': { auth } } }), {
      mode: 0o600, flag: 'wx',
    });
  }
  return 'ready';
}

export async function probePrivatePackageSourceIdentity(
  handle: string,
  owner: string,
  selectPackages: (signal: AbortSignal) => Promise<readonly string[]>,
): Promise<{
  status: 'signed_out' | 'authorized' | 'expired' | 'forbidden' | 'unknown';
  verification_reason: string;
  account_login?: string;
}> {
  if (!isPrivatePackageSourceHandle(handle)) {
    return { status: 'signed_out', verification_reason: 'provider_credential_unavailable' };
  }
  const selected = await selectedCredentialAsync(handle);
  if (!selected) return { status: 'signed_out', verification_reason: 'provider_credential_unavailable' };
  try {
    const signal = AbortSignal.timeout(15_000);
    const response = await fetch('https://api.github.com/user', {
      headers: { Authorization: `Bearer ${selected.token}`, Accept: 'application/vnd.github+json' },
      redirect: 'error',
      signal,
    });
    if (!response.ok) {
      await response.body?.cancel();
      if (response.status === 401) return { status: 'expired', verification_reason: 'provider_credential_expired' };
      if (response.status === 403) return { status: 'forbidden', verification_reason: 'provider_identity_forbidden' };
      return { status: 'unknown', verification_reason: 'software_source_verification_unavailable' };
    }
    const user = await response.json();
    if (!Number.isSafeInteger(user?.id) || user.id <= 0 || typeof user.login !== 'string' || !user.login.trim()) {
      return { status: 'unknown', verification_reason: 'software_source_verification_unavailable' };
    }

    const packages = await selectPackages(signal);
    if (!packages.length) return { status: 'unknown', verification_reason: 'registry_package_probe_unavailable' };
    const auth = Buffer.from(`${selected.username}:${selected.token}`).toString('base64');
    let unavailable = false;
    for (const packageId of packages) {
      const repository = `${owner}/${packageRegistryNamespace('authorized_only')}/${packageId}`;
      const tokenUrl = new URL('https://ghcr.io/token');
      tokenUrl.searchParams.set('service', 'ghcr.io');
      tokenUrl.searchParams.set('scope', `repository:${repository}:pull`);
      const exchange = await fetch(tokenUrl, {
        headers: { Authorization: `Basic ${auth}` },
        redirect: 'error',
        signal,
      });
      if (!exchange.ok) {
        await exchange.body?.cancel();
        if (exchange.status === 401) return { status: 'expired', verification_reason: 'registry_credential_expired' };
        if (exchange.status === 403 || exchange.status === 404) continue;
        unavailable = true;
        continue;
      }
      const body = await exchange.json();
      const token = body?.token ?? body?.access_token;
      if (typeof token !== 'string' || !token) continue;
      const manifest = await fetch(`https://ghcr.io/v2/${repository}/manifests/latest-stable`, {
        method: 'HEAD',
        headers: {
          Authorization: `Bearer ${token}`,
          Accept: 'application/vnd.oci.image.manifest.v1+json, application/vnd.docker.distribution.manifest.v2+json',
        },
        redirect: 'error',
        signal,
      });
      if (manifest.ok) {
        return {
          status: 'authorized',
          verification_reason: 'provider_identity_and_registry_package_read_verified',
          account_login: user.login.trim(),
        };
      }
      if (manifest.status !== 401 && manifest.status !== 403 && manifest.status !== 404) unavailable = true;
    }
    return unavailable
      ? { status: 'unknown', verification_reason: 'registry_access_verification_unavailable' }
      : { status: 'forbidden', verification_reason: 'registry_package_read_scope_missing' };
  } catch {
    // Provider errors can contain account details. Return only the stable verification result.
    return { status: 'unknown', verification_reason: 'software_source_verification_unavailable' };
  }
}
