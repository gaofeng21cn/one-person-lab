export const DEFAULT_OPL_MIRROR_ORIGIN = 'https://dl.medopl.com';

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

/** Restrict GHCR mirror routing strictly to anonymous public OPL repositories. */
export function isPublicMirroredOciRepo(
  registry: string,
  repository: string,
  hasAuthHeader: boolean,
): boolean {
  if (hasAuthHeader || registry !== 'ghcr.io') return false;
  return PUBLIC_MIRRORED_OCI_REPO_RE.test(repository);
}
