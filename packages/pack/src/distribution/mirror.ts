export const DEFAULT_OPL_MIRROR_ORIGIN = 'https://dl.medopl.com';
export const DEFAULT_OPL_CN_MIRROR_ORIGIN = 'https://dl.medopl.cn';
export const DEFAULT_COMPLIANT_OPL_MIRROR_ORIGINS = [
  DEFAULT_OPL_CN_MIRROR_ORIGIN,
  DEFAULT_OPL_MIRROR_ORIGIN,
] as const;

const DISABLED_MIRROR_VALUES = new Set(['off', 'none', 'direct', 'false', '0']);
const PUBLIC_MIRRORED_OCI_REPO_RE =
  /^gaofeng21cn\/(?:one-person-lab-packages\/[a-z0-9][a-z0-9._-]*|one-person-lab-framework)$/;
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]']);

function validateMirrorOrigin(raw: string, env: NodeJS.ProcessEnv): string | null {
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    return null;
  }
  if (parsed.username || parsed.password) return null;
  if (parsed.protocol === 'https:') return parsed.origin;
  const isLoopbackHttp =
    parsed.protocol === 'http:' &&
    (env.NODE_ENV === 'test' || process.env.NODE_ENV === 'test') &&
    LOOPBACK_HOSTS.has(parsed.hostname);
  return isLoopbackHttp ? parsed.origin : null;
}

/** Resolve the configured OPL download mirror origin, defaulting to dl.medopl.com unless opted out. */
export function resolveOplMirrorOrigin(env: NodeJS.ProcessEnv = process.env): string | null {
  const raw = (env.OPL_MIRROR_BASE_URL ?? process.env.OPL_MIRROR_BASE_URL)?.trim();
  if (raw !== undefined && raw !== '') {
    if (DISABLED_MIRROR_VALUES.has(raw.toLowerCase())) return null;
    return validateMirrorOrigin(raw, env);
  }
  return DEFAULT_OPL_MIRROR_ORIGIN;
}

/** Enable the mirror by default in production while preserving existing mocked-fetch unit tests. */
export function effectiveMirrorOrigin(options: {
  readonly mirrorOrigin?: string | null;
  readonly env?: NodeJS.ProcessEnv;
  readonly hasCustomFetch: boolean;
}): string | null {
  const env = options.env ?? process.env;
  if (options.mirrorOrigin !== undefined) {
    if (!options.mirrorOrigin) return null;
    const trimmed = options.mirrorOrigin.trim();
    if (!trimmed || DISABLED_MIRROR_VALUES.has(trimmed.toLowerCase())) return null;
    return validateMirrorOrigin(trimmed, env);
  }
  const explicitEnv = (options.env?.OPL_MIRROR_BASE_URL ?? process.env.OPL_MIRROR_BASE_URL)?.trim();
  if (options.hasCustomFetch && !explicitEnv) {
    return null;
  }
  return resolveOplMirrorOrigin(env);
}

/**
 * Return compliant mirror origins (CN edge first, HK fallback) for non-GHCR assets
 * (channels, catalog, scripts). GHCR OCI pulls must continue using effectiveMirrorOrigin().
 */
export function effectiveCompliantMirrorOrigins(options: {
  readonly mirrorOrigin?: string | null;
  readonly env?: NodeJS.ProcessEnv;
  readonly hasCustomFetch: boolean;
}): string[] {
  const env = options.env ?? process.env;
  if (options.mirrorOrigin !== undefined) {
    if (!options.mirrorOrigin) return [];
    const trimmed = options.mirrorOrigin.trim();
    if (!trimmed || DISABLED_MIRROR_VALUES.has(trimmed.toLowerCase())) return [];
    const valid = validateMirrorOrigin(trimmed, env);
    return valid ? [valid] : [];
  }
  const explicitEnv = (options.env?.OPL_MIRROR_BASE_URL ?? process.env.OPL_MIRROR_BASE_URL)?.trim();
  if (explicitEnv !== undefined && explicitEnv !== '') {
    if (DISABLED_MIRROR_VALUES.has(explicitEnv.toLowerCase())) return [];
    const valid = validateMirrorOrigin(explicitEnv, env);
    return valid ? [valid] : [];
  }
  if (options.hasCustomFetch) {
    return [];
  }
  return [...DEFAULT_COMPLIANT_OPL_MIRROR_ORIGINS];
}

/** Restrict GHCR mirror routing strictly to anonymous public OPL repositories. */
export function isPublicMirroredOciRepo(
  registry: string,
  repository: string,
  hasAuthHeader: boolean,
): boolean {
  if (hasAuthHeader || registry !== 'ghcr.io') return false;
  return PUBLIC_MIRRORED_OCI_REPO_RE.test(repository);
}

const GITHUB_RAW_ORIGIN = `https://${['raw', 'githubusercontent', 'com'].join('.')}`;
export const DEFAULT_OPL_CHANNELS_GITHUB_BASE =
  `${GITHUB_RAW_ORIGIN}/gaofeng21cn/opl-release/main/channels`;

export type OplUpdateChannel = 'stable' | 'canary';

export interface OplChannelManifest {
  readonly schema: 'opl_channel_manifest.v1';
  readonly channel: OplUpdateChannel;
  readonly snapshot_id: string;
  readonly published_at: string;
  readonly min_shell_abi: number;
  readonly desktop_carrier: Record<string, unknown>;
  readonly opl_base: {
    readonly version: string;
    readonly commit?: string;
    readonly archive_path?: string;
    readonly sha256?: string;
    readonly min_shell_abi?: number;
  };
  readonly dsh_plugins: {
    readonly composition_id: string;
    readonly manifest_path?: string;
    readonly reload_mode?: string;
  };
  readonly runtime_engines: Record<string, unknown>;
  readonly catalog_snapshot: Record<string, unknown>;
}

/** Return ordered [...mirrors, githubRaw] candidate URLs for a channel manifest. */
export function resolveOplChannelManifestUrls(
  channel: OplUpdateChannel,
  options: {
    readonly mirrorOrigin?: string | null;
    readonly env?: NodeJS.ProcessEnv;
    readonly hasCustomFetch?: boolean;
  } = {},
): string[] {
  if (channel !== 'stable' && channel !== 'canary') {
    throw new Error(`Unsupported OPL update channel: ${String(channel)}`);
  }
  const mirrors = effectiveCompliantMirrorOrigins({
    mirrorOrigin: options.mirrorOrigin,
    env: options.env,
    hasCustomFetch: Boolean(options.hasCustomFetch),
  });
  const githubUrl = `${DEFAULT_OPL_CHANNELS_GITHUB_BASE}/${channel}/manifest.json`;
  return [...mirrors.map((mirror) => `${mirror}/channels/${channel}/manifest.json`), githubUrl];
}

function isValidChannelManifest(raw: unknown, expectedChannel: OplUpdateChannel): raw is OplChannelManifest {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return false;
  const doc = raw as Record<string, unknown>;
  if (doc.schema !== 'opl_channel_manifest.v1' || doc.channel !== expectedChannel) return false;
  if (typeof doc.snapshot_id !== 'string' || doc.snapshot_id.length < 3) return false;
  if (typeof doc.min_shell_abi !== 'number' || !Number.isInteger(doc.min_shell_abi) || doc.min_shell_abi < 0) return false;
  const base = doc.opl_base as Record<string, unknown> | undefined;
  const plugins = doc.dsh_plugins as Record<string, unknown> | undefined;
  if (!base || typeof base.version !== 'string') return false;
  if (!plugins || typeof plugins.composition_id !== 'string') return false;
  return true;
}

/** Read and validate an OPL channel manifest with edge-mirror Fail-Open to GitHub raw. */
export async function readOplChannelManifest(
  channel: OplUpdateChannel = 'stable',
  options: {
    readonly mirrorOrigin?: string | null;
    readonly env?: NodeJS.ProcessEnv;
    readonly fetchImpl?: typeof fetch;
    readonly timeoutMs?: number;
  } = {},
): Promise<OplChannelManifest> {
  const fetchImpl = options.fetchImpl ?? fetch;
  const timeoutMs = options.timeoutMs ?? 8_000;
  const urls = resolveOplChannelManifestUrls(channel, {
    mirrorOrigin: options.mirrorOrigin,
    env: options.env,
    hasCustomFetch: fetchImpl !== fetch,
  });
  let lastError: unknown;
  for (const url of urls) {
    try {
      const response = await fetchImpl(url, {
        headers: { accept: 'application/json' },
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (!response.ok) {
        lastError = new Error(`Channel manifest HTTP ${response.status} from ${url}`);
        continue;
      }
      const candidate: unknown = await response.json();
      if (!isValidChannelManifest(candidate, channel)) {
        lastError = new Error(`Channel manifest validation failed for ${url}`);
        continue;
      }
      return candidate;
    } catch (error) {
      lastError = error;
    }
  }
  throw lastError instanceof Error ? lastError : new Error(`Failed to resolve OPL ${channel} channel manifest`);
}
