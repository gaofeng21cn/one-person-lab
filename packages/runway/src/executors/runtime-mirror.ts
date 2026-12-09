import crypto from 'node:crypto';
import fs from 'node:fs';

export const DEFAULT_MIRROR_CONNECT_TIMEOUT_MS = 8_000;
export const DEFAULT_TRANSFER_IDLE_TIMEOUT_MS = 60_000;

export interface MirrorCodexEntry {
  readonly version: string;
  readonly url: string;
  readonly upstream_url?: string;
  readonly shasum?: string;
  readonly sha256?: string;
  readonly size_bytes?: number;
  readonly integrity?: string;
}

export interface MirrorAgyPlatformEntry {
  readonly url: string;
  readonly upstream_url?: string;
  readonly sha256: string;
  readonly size_bytes?: number;
}

export interface MirrorToolManifest {
  readonly version?: string;
  readonly package?: MirrorCodexEntry;
  readonly platforms?: Record<string, {
    readonly url: string;
    readonly sha256: string;
    readonly upstream_url?: string;
    readonly size_bytes?: number;
  }>;
}

export interface RuntimeDepsMirrorManifest {
  readonly schema: string;
  readonly generated_at?: string;
  readonly codex_cli?: {
    readonly version: string;
    readonly package: MirrorCodexEntry;
    readonly platforms?: Record<string, MirrorCodexEntry>;
  };
  readonly agy_cli?: {
    readonly version: string;
    readonly raw_version?: string;
    readonly platforms?: Record<string, MirrorAgyPlatformEntry>;
  };
  readonly tools?: Record<string, MirrorToolManifest>;
}

export function resolveRuntimeMirrorBaseUrl(env: NodeJS.ProcessEnv = process.env): string | null {
  const disabled = env.OPL_DL_MIRROR_DISABLED?.trim();
  if (disabled === '1' || disabled?.toLowerCase() === 'true') {
    return null;
  }
  const explicit = env.OPL_DL_MIRROR_BASE_URL?.trim();
  const raw = explicit || 'https://dl.medopl.com';
  try {
    const parsed = new URL(raw);
    if ((parsed.protocol !== 'https:' && parsed.protocol !== 'http:') || parsed.username || parsed.password) return null;
    return raw.replace(/\/+$/, '');
  } catch {
    return null;
  }
}

export async function fetchMirrorJson<T>(
  url: string,
  options: {
    readonly timeoutMs?: number;
    readonly fetchImpl?: typeof fetch;
  } = {},
): Promise<T> {
  const fetchImpl = options.fetchImpl ?? fetch;
  const timeoutMs = options.timeoutMs ?? DEFAULT_MIRROR_CONNECT_TIMEOUT_MS;
  const response = await fetchImpl(url, {
    headers: { Accept: 'application/json' },
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!response.ok) {
    throw new Error(`Mirror metadata HTTP ${response.status} from ${url}`);
  }
  return (await response.json()) as T;
}

export async function fetchRuntimeMirrorManifest(
  env: NodeJS.ProcessEnv = process.env,
  fetchImpl: typeof fetch = fetch,
): Promise<{ mirrorBase: string; manifest: RuntimeDepsMirrorManifest } | null> {
  const mirrorBase = resolveRuntimeMirrorBaseUrl(env);
  if (!mirrorBase) return null;
  const manifest = await fetchMirrorJson<RuntimeDepsMirrorManifest>(
    `${mirrorBase}/runtime-deps/manifest.json`,
    { timeoutMs: DEFAULT_MIRROR_CONNECT_TIMEOUT_MS, fetchImpl },
  );
  if (manifest?.schema !== 'opl_runtime_deps_mirror_manifest.v1') {
    throw new Error('Invalid runtime-deps mirror manifest schema.');
  }
  return { mirrorBase, manifest };
}

export function selectMirrorToolArtifact(
  resolved: Awaited<ReturnType<typeof fetchRuntimeMirrorManifest>>,
  toolId: string,
  platform: string,
) {
  const tool = resolved?.manifest.tools?.[toolId];
  const legacyAgy = toolId === 'agy-cli' ? resolved?.manifest.agy_cli : undefined;
  const legacyCodex = toolId === 'codex-cli' ? resolved?.manifest.codex_cli : undefined;
  const toolArtifact = tool?.package ?? tool?.platforms?.[platform];
  const artifact = toolArtifact ?? legacyAgy?.platforms?.[platform]
    ?? legacyCodex?.platforms?.[platform] ?? legacyCodex?.package;
  const version = toolArtifact ? tool?.version : legacyAgy?.version ?? legacyCodex?.version;
  if (!resolved || !artifact || typeof artifact.url !== 'string') return null;
  const sha256 = typeof artifact.sha256 === 'string' && /^[a-f0-9]{64}$/i.test(artifact.sha256)
    ? artifact.sha256.toLowerCase() : undefined;
  const integrity = 'integrity' in artifact && typeof artifact.integrity === 'string'
    && /^sha512-[A-Za-z0-9+/]+={0,2}$/.test(artifact.integrity) ? artifact.integrity : undefined;
  if (!sha256 && !integrity) return null;
  let url: URL;
  try {
    url = new URL(artifact.url, `${resolved.mirrorBase}/`);
  } catch {
    return null;
  }
  if (url.origin !== new URL(resolved.mirrorBase).origin || url.username || url.password) return null;
  return {
    url: url.href,
    ...(version ? { version } : {}),
    ...(typeof artifact.size_bytes === 'number' && Number.isSafeInteger(artifact.size_bytes) && artifact.size_bytes > 0
      ? { size_bytes: artifact.size_bytes } : {}),
    ...(sha256 ? { sha256 } : {}),
    ...(integrity ? { integrity } : {}),
    ...(typeof artifact.upstream_url === 'string' ? { upstream_url: artifact.upstream_url } : {}),
  };
}

export async function resolveMirrorToolArtifact(
  toolId: string,
  platform: string,
  env: NodeJS.ProcessEnv = process.env,
  fetchImpl: typeof fetch = fetch,
) {
  try {
    return selectMirrorToolArtifact(await fetchRuntimeMirrorManifest(env, fetchImpl), toolId, platform);
  } catch {
    return null;
  }
}

export async function streamVerifiedDownload(input: {
  readonly url: string;
  readonly destination: string;
  readonly expectedSha256?: string;
  readonly expectedSha512Integrity?: string;
  readonly connectTimeoutMs?: number;
  readonly idleTimeoutMs?: number;
  readonly redirect?: RequestRedirect;
  readonly fetchImpl?: typeof fetch;
}): Promise<void> {
  const fetchImpl = input.fetchImpl ?? fetch;
  const connectTimeoutMs = input.connectTimeoutMs ?? 15_000;
  const idleTimeoutMs = input.idleTimeoutMs ?? DEFAULT_TRANSFER_IDLE_TIMEOUT_MS;

  await fs.promises.rm(input.destination, { force: true });
  const controller = new AbortController();
  const connectTimer = setTimeout(
    () => controller.abort(new Error(`Connection timed out after ${connectTimeoutMs}ms.`)),
    connectTimeoutMs,
  );
  let idleTimer: NodeJS.Timeout | null = null;

  try {
    const response = await fetchImpl(input.url, {
      signal: controller.signal,
      ...(input.redirect ? { redirect: input.redirect } : {}),
    });
    clearTimeout(connectTimer);
    if (!response.ok || !response.body) {
      throw new Error(`Archive download failed with HTTP ${response.status}.`);
    }

    const sha256 = input.expectedSha256 ? crypto.createHash('sha256') : null;
    const sha512 = input.expectedSha512Integrity ? crypto.createHash('sha512') : null;
    const reader = response.body.getReader();

    idleTimer = setTimeout(
      () => controller.abort(new Error('Archive transfer stopped making progress.')),
      idleTimeoutMs,
    );

    async function* verifiedChunks() {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) return;
        idleTimer?.refresh();
        sha256?.update(value);
        sha512?.update(value);
        yield value;
      }
    }

    await fs.promises.writeFile(input.destination, verifiedChunks(), { flag: 'wx', mode: 0o600 });

    if (sha256 && input.expectedSha256) {
      const actualHex = sha256.digest('hex');
      if (actualHex !== input.expectedSha256.toLowerCase()) {
        throw new Error(`Archive SHA-256 mismatch (expected ${input.expectedSha256}, got ${actualHex}).`);
      }
    }
    if (sha512 && input.expectedSha512Integrity) {
      const actualIntegrity = `sha512-${sha512.digest('base64')}`;
      if (actualIntegrity !== input.expectedSha512Integrity) {
        throw new Error('Archive SHA-512 integrity mismatch.');
      }
    }
  } catch (error) {
    await fs.promises.rm(input.destination, { force: true });
    throw error;
  } finally {
    clearTimeout(connectTimer);
    if (idleTimer) clearTimeout(idleTimer);
    controller.abort();
  }
}
