import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

export const DEFAULT_MIRROR_CONNECT_TIMEOUT_MS = 8_000;
export const DEFAULT_TRANSFER_IDLE_TIMEOUT_MS = 60_000;
export const DEFAULT_LOW_SPEED_LIMIT_BYTES_PER_SEC = 16 * 1024;
export const DEFAULT_LOW_SPEED_TIME_MS = 15_000;
export const DEFAULT_MAX_RESUME_ATTEMPTS = 2;
export const DEFAULT_PROBE_BYTES = 512 * 1024;
export const DEFAULT_PROBE_TIMEOUT_MS = 4_000;
export const DEFAULT_PROBE_EARLY_GRACE_MS = 800;
export const DEFAULT_PROBE_EARLY_MIN_BPS = 2_000_000;
export const DEFAULT_SLOW_ROUTE_THRESHOLD_BPS = 1_500_000;
export const DEFAULT_SLOW_ROUTE_WINDOW_MS = 15_000;
export const DEFAULT_MIN_REMAINING_BYTES_FOR_SWITCH = 15 * 1024 * 1024;
export const DEFAULT_SWITCH_GAIN_RATIO = 1.8;
export const DEFAULT_MIN_ALTERNATE_BPS = 2_000_000;
export const DEFAULT_REPROBE_COOLDOWN_MS = 60_000;
export const DEFAULT_MAX_MID_TRANSFER_SWITCHES = 3;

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

export const DEFAULT_CN_RUNTIME_MIRROR_BASE_URL = 'https://dl.medopl.cn';
export const DEFAULT_HK_RUNTIME_MIRROR_BASE_URL = 'https://dl.medopl.com';
export const DEFAULT_RUNTIME_MIRROR_BASE_URLS = [
  DEFAULT_CN_RUNTIME_MIRROR_BASE_URL,
  DEFAULT_HK_RUNTIME_MIRROR_BASE_URL,
] as const;

export function resolveRuntimeMirrorBaseUrls(env: NodeJS.ProcessEnv = process.env): string[] {
  const disabled = env.OPL_DL_MIRROR_DISABLED?.trim();
  if (disabled === '1' || disabled?.toLowerCase() === 'true') {
    return [];
  }
  const explicit = env.OPL_DL_MIRROR_BASE_URL?.trim();
  if (explicit) {
    try {
      const parsed = new URL(explicit);
      if ((parsed.protocol !== 'https:' && parsed.protocol !== 'http:') || parsed.username || parsed.password) return [];
      return [explicit.replace(/\/+$/, '')];
    } catch {
      return [];
    }
  }
  return [...DEFAULT_RUNTIME_MIRROR_BASE_URLS];
}

export function resolveRuntimeMirrorBaseUrl(env: NodeJS.ProcessEnv = process.env): string | null {
  return resolveRuntimeMirrorBaseUrls(env)[0] ?? null;
}

export async function fetchMirrorJson<T>(
  url: string,
  options: {
    readonly timeoutMs?: number;
    readonly fetchImpl?: typeof fetch;
    readonly signal?: AbortSignal;
  } = {},
): Promise<T> {
  const fetchImpl = options.fetchImpl ?? fetch;
  const timeoutMs = options.timeoutMs ?? DEFAULT_MIRROR_CONNECT_TIMEOUT_MS;
  const timeoutSignal = AbortSignal.timeout(timeoutMs);
  const signal = options.signal ? AbortSignal.any([timeoutSignal, options.signal]) : timeoutSignal;
  const response = await fetchImpl(url, {
    headers: { Accept: 'application/json' },
    signal,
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
  const bases = resolveRuntimeMirrorBaseUrls(env);
  if (bases.length === 0) return null;

  const loadOne = async (mirrorBase: string, signal?: AbortSignal) => {
    const manifest = await fetchMirrorJson<RuntimeDepsMirrorManifest>(
      `${mirrorBase}/runtime-deps/manifest.json`,
      { timeoutMs: DEFAULT_MIRROR_CONNECT_TIMEOUT_MS, fetchImpl, signal },
    );
    if (manifest?.schema !== 'opl_runtime_deps_mirror_manifest.v1') {
      throw new Error('Invalid runtime-deps mirror manifest schema.');
    }
    return { mirrorBase, manifest };
  };

  if (bases.length === 1) {
    return loadOne(bases[0]!);
  }
  if (fetchImpl === fetch) {
    const raceController = new AbortController();
    try {
      return await Promise.any(bases.map((base) => loadOne(base, raceController.signal)));
    } finally {
      raceController.abort();
    }
  }
  let lastError: unknown;
  for (const base of bases) {
    try {
      return await loadOne(base);
    } catch (error) {
      lastError = error;
    }
  }
  throw lastError instanceof Error ? lastError : new Error('Failed to fetch runtime-deps mirror manifest.');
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

export interface StreamVerifiedDownloadOptions {
  readonly url: string;
  readonly destination: string;
  readonly expectedSha256?: string;
  readonly expectedSha512Integrity?: string;
  readonly connectTimeoutMs?: number;
  readonly idleTimeoutMs?: number;
  readonly minSpeedBytesPerSec?: number;
  readonly lowSpeedDurationMs?: number;
  readonly maxResumeAttempts?: number;
  readonly retryDelayMs?: number;
  readonly redirect?: RequestRedirect;
  readonly fetchImpl?: typeof fetch;
}

export interface DownloadSourceSpec {
  readonly url: string;
  readonly label?: 'mirror' | 'upstream';
  readonly connectTimeoutMs?: number;
  readonly redirect?: RequestRedirect;
}

export interface SourceSpeedProbeResult {
  readonly source: DownloadSourceSpec;
  readonly bytesRead: number;
  readonly ttfbMs: number;
  readonly bodyElapsedMs: number;
  readonly effectiveBps: number;
  readonly ok: boolean;
}

export interface RankDownloadSourcesOptions {
  readonly expectedSizeBytes?: number;
  readonly probeBytes?: number;
  readonly connectTimeoutMs?: number;
  readonly timeoutMs?: number;
  readonly earlyFinishGraceMs?: number;
  readonly earlyFinishMinBps?: number;
  readonly minValidProbeBytes?: number;
  readonly fetchImpl?: typeof fetch;
}

export interface StreamVerifiedDownloadFromSourcesOptions {
  readonly sources: readonly DownloadSourceSpec[];
  readonly destination: string;
  readonly expectedSha256?: string;
  readonly expectedSha512Integrity?: string;
  readonly expectedSizeBytes?: number;
  readonly probeSources?: boolean;
  readonly probeBytes?: number;
  readonly probeTimeoutMs?: number;
  readonly probeEarlyFinishGraceMs?: number;
  readonly probeEarlyFinishMinBps?: number;
  readonly slowRouteThresholdBytesPerSec?: number;
  readonly slowRouteWindowMs?: number;
  readonly minRemainingBytesForSwitch?: number;
  readonly minSwitchGainRatio?: number;
  readonly minAlternateSpeedBytesPerSec?: number;
  readonly reprobeCooldownMs?: number;
  readonly maxMidTransferSwitches?: number;
  readonly idleTimeoutMs?: number;
  readonly minSpeedBytesPerSec?: number;
  readonly lowSpeedDurationMs?: number;
  readonly maxResumeAttempts?: number;
  readonly retryDelayMs?: number;
  readonly fetchImpl?: typeof fetch;
}

class TransferRetryableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'TransferRetryableError';
  }
}

class TransferFatalError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'TransferFatalError';
  }
}

class TransferSwitchSourceError extends Error {
  readonly targetSource: DownloadSourceSpec;
  readonly targetBps: number;
  readonly previousBps: number;

  constructor(targetSource: DownloadSourceSpec, targetBps: number, previousBps: number) {
    super(`Switching download source to ${targetSource.url} (${Math.round(targetBps)} B/s vs ${Math.round(previousBps)} B/s)`);
    this.name = 'TransferSwitchSourceError';
    this.targetSource = targetSource;
    this.targetBps = targetBps;
    this.previousBps = previousBps;
  }
}

function parseContentRangeHeader(
  rawHeader: string | null,
): { start: number; end: number; total: number | null } | null {
  if (!rawHeader) return null;
  const match = rawHeader.trim().match(/^bytes\s+(\d+)-(\d+)\/(\d+|\*)$/i);
  if (!match) return null;
  const start = Number(match[1]);
  const end = Number(match[2]);
  const total = match[3] === '*' ? null : Number(match[3]);
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || end < start) {
    return null;
  }
  if (total !== null && (!Number.isSafeInteger(total) || total <= end)) {
    return null;
  }
  return { start, end, total };
}

function parsePositiveContentLength(rawHeader: string | null): number | null {
  if (!rawHeader) return null;
  const trimmed = rawHeader.trim();
  if (!/^\d+$/.test(trimmed)) return null;
  const parsed = Number(trimmed);
  return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : null;
}

function isRetryableHttpStatus(status: number): boolean {
  return status === 408 || status === 425 || status === 429 || (status >= 500 && status <= 504);
}

function isRetryableTransferFailure(error: unknown): boolean {
  if (error instanceof TransferFatalError) return false;
  if (error instanceof TransferRetryableError) return true;
  if (!(error instanceof Error)) return false;
  if (error.name === 'AbortError' || error.name === 'TimeoutError' || error.name === 'TypeError') {
    return true;
  }
  const code = (error as NodeJS.ErrnoException).code;
  if (
    code === 'ECONNRESET'
    || code === 'ETIMEDOUT'
    || code === 'EPIPE'
    || code === 'ECONNREFUSED'
    || code === 'UND_ERR_SOCKET'
    || code === 'UND_ERR_BODY_TIMEOUT'
    || code === 'UND_ERR_HEADERS_TIMEOUT'
  ) {
    return true;
  }
  return /terminated|network|socket|aborted|timed out|premature/i.test(error.message);
}

async function readNextChunkWithAbort(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  signal: AbortSignal,
): Promise<ReadableStreamReadResult<Uint8Array>> {
  if (signal.aborted) {
    throw signal.reason instanceof Error
      ? signal.reason
      : new TransferRetryableError('Archive transfer aborted.');
  }
  let onAbort: (() => void) | null = null;
  const abortPromise = new Promise<never>((_, reject) => {
    onAbort = () => {
      reject(
        signal.reason instanceof Error
          ? signal.reason
          : new TransferRetryableError('Archive transfer aborted.'),
      );
    };
    signal.addEventListener('abort', onAbort, { once: true });
  });
  try {
    return await Promise.race([reader.read(), abortPromise]);
  } finally {
    if (onAbort) {
      signal.removeEventListener('abort', onAbort);
    }
  }
}

function computeEffectiveProbeScoreBps(
  bytesRead: number,
  ttfbMs: number,
  bodyElapsedMs: number,
  expectedSizeBytes?: number,
): number {
  if (bytesRead <= 0) return 0;
  const refBytes = expectedSizeBytes && expectedSizeBytes > 0 ? expectedSizeBytes : 50 * 1024 * 1024;
  const safeBodySec = Math.max(bodyElapsedMs, 1) / 1000;
  const bodyBps = bytesRead / safeBodySec;
  const ttfbSec = Math.max(ttfbMs, 0) / 1000;
  const estTotalSec = ttfbSec + (refBytes / Math.max(bodyBps, 1));
  return Math.max(1, Math.round(refBytes / Math.max(estTotalSec, 0.001)));
}

function deduplicateSources(sources: readonly DownloadSourceSpec[]): DownloadSourceSpec[] {
  const seen = new Set<string>();
  const unique: DownloadSourceSpec[] = [];
  for (const source of sources) {
    if (!source?.url || seen.has(source.url)) continue;
    seen.add(source.url);
    unique.push(source);
  }
  return unique;
}

async function probeSourcesInternal(
  sources: readonly DownloadSourceSpec[],
  options: RankDownloadSourcesOptions = {},
): Promise<SourceSpeedProbeResult[]> {
  const unique = deduplicateSources(sources).slice(0, 3);
  if (unique.length === 0) return [];
  const fetchImpl = options.fetchImpl ?? fetch;
  const targetProbeBytes = Math.max(
    1,
    options.expectedSizeBytes && options.expectedSizeBytes > 0
      ? Math.min(options.probeBytes ?? DEFAULT_PROBE_BYTES, options.expectedSizeBytes)
      : (options.probeBytes ?? DEFAULT_PROBE_BYTES),
  );
  const minValidBytes = Math.max(1, Math.min(options.minValidProbeBytes ?? 16 * 1024, targetProbeBytes));
  const timeoutMs = options.timeoutMs ?? DEFAULT_PROBE_TIMEOUT_MS;
  const earlyGraceMs = options.earlyFinishGraceMs ?? DEFAULT_PROBE_EARLY_GRACE_MS;
  const earlyMinBps = options.earlyFinishMinBps ?? DEFAULT_PROBE_EARLY_MIN_BPS;

  const raceController = new AbortController();
  const perProbeControllers = unique.map(() => new AbortController());
  const overallTimer = setTimeout(() => raceController.abort(), timeoutMs);
  overallTimer.unref?.();

  let fastTimer: NodeJS.Timeout | null = null;
  const results: Array<SourceSpeedProbeResult | null> = new Array(unique.length).fill(null);

  const probeTasks = unique.map(async (source, idx) => {
    const controller = perProbeControllers[idx]!;
    const onGlobalAbort = () => controller.abort();
    raceController.signal.addEventListener('abort', onGlobalAbort, { once: true });

    const startedAt = performance.now();
    let firstByteAt = 0;
    let bytesRead = 0;
    let reader: ReadableStreamDefaultReader<Uint8Array> | null = null;
    try {
      const response = await fetchImpl(source.url, {
        headers: {
          'Accept-Encoding': 'identity',
          Range: `bytes=0-${targetProbeBytes - 1}`,
        },
        signal: controller.signal,
        ...(source.redirect ? { redirect: source.redirect } : {}),
      });
      if (response.status !== 200 && response.status !== 206) {
        await response.body?.cancel().catch(() => {});
        throw new Error(`Probe HTTP ${response.status}`);
      }
      if (!response.body) {
        throw new Error('Probe response has empty body');
      }
      reader = response.body.getReader();
      while (bytesRead < targetProbeBytes && !controller.signal.aborted) {
        const { done, value } = await readNextChunkWithAbort(reader, controller.signal);
        if (done) break;
        if (!value || value.byteLength === 0) continue;
        if (firstByteAt === 0) {
          firstByteAt = performance.now();
        }
        bytesRead += Math.min(value.byteLength, targetProbeBytes - bytesRead);
        if (bytesRead >= targetProbeBytes) {
          void reader.cancel().catch(() => {});
          break;
        }
      }
      const doneAt = performance.now();
      const effectiveFirst = firstByteAt > 0 ? firstByteAt : doneAt;
      const ttfbMs = Math.max(0, effectiveFirst - startedAt);
      const bodyElapsedMs = Math.max(1, doneAt - effectiveFirst);
      const contentLen = parsePositiveContentLength(response.headers.get('content-length'));
      const fullShort = response.status === 200 && contentLen !== null && contentLen <= targetProbeBytes && bytesRead >= contentLen;
      const ok = !controller.signal.aborted && (bytesRead >= targetProbeBytes || bytesRead >= minValidBytes || fullShort);
      const effectiveBps = ok ? computeEffectiveProbeScoreBps(bytesRead, ttfbMs, bodyElapsedMs, options.expectedSizeBytes) : 0;
      const result: SourceSpeedProbeResult = { source, bytesRead, ttfbMs, bodyElapsedMs, effectiveBps, ok };
      results[idx] = result;
      if (ok && (unique.length === 1 || effectiveBps >= earlyMinBps) && !fastTimer && !raceController.signal.aborted) {
        fastTimer = setTimeout(() => raceController.abort(), earlyGraceMs);
        fastTimer.unref?.();
      }
      return result;
    } catch {
      const doneAt = performance.now();
      const effectiveFirst = firstByteAt > 0 ? firstByteAt : doneAt;
      const failResult: SourceSpeedProbeResult = {
        source,
        bytesRead,
        ttfbMs: Math.max(0, effectiveFirst - startedAt),
        bodyElapsedMs: Math.max(1, doneAt - effectiveFirst),
        effectiveBps: 0,
        ok: false,
      };
      results[idx] = failResult;
      return failResult;
    } finally {
      raceController.signal.removeEventListener('abort', onGlobalAbort);
      await reader?.cancel().catch(() => {});
    }
  });

  await Promise.allSettled(probeTasks);
  clearTimeout(overallTimer);
  if (fastTimer) clearTimeout(fastTimer);

  const finalized = unique.map((source, idx) => ({
    idx,
    res: results[idx] ?? { source, bytesRead: 0, ttfbMs: 0, bodyElapsedMs: 0, effectiveBps: 0, ok: false },
  }));
  finalized.sort((a, b) => {
    if (a.res.ok !== b.res.ok) return a.res.ok ? -1 : 1;
    if (a.res.effectiveBps !== b.res.effectiveBps) return b.res.effectiveBps - a.res.effectiveBps;
    return a.idx - b.idx;
  });
  return finalized.map((entry) => entry.res);
}

export async function rankDownloadSources(
  sources: readonly DownloadSourceSpec[],
  options: RankDownloadSourcesOptions = {},
): Promise<SourceSpeedProbeResult[]> {
  const unique = deduplicateSources(sources).slice(0, 3);
  if (unique.length === 0) return [];
  if (unique.length === 1) {
    return [{
      source: unique[0]!,
      bytesRead: 0,
      ttfbMs: 0,
      bodyElapsedMs: 0,
      effectiveBps: 0,
      ok: true,
    }];
  }
  return probeSourcesInternal(unique, options);
}

export async function streamVerifiedDownloadFromSources(
  input: StreamVerifiedDownloadFromSourcesOptions,
): Promise<{ readonly sourceUrl: string; readonly sourceLabel: 'mirror' | 'upstream'; readonly switched: boolean }> {
  const uniqueSources = deduplicateSources(input.sources);
  if (uniqueSources.length === 0) {
    throw new TransferFatalError('At least one download source is required.');
  }

  const fetchImpl = input.fetchImpl ?? fetch;
  const shouldProbe = input.probeSources ?? (fetchImpl === fetch);
  const idleTimeoutMs = input.idleTimeoutMs ?? DEFAULT_TRANSFER_IDLE_TIMEOUT_MS;
  const minSpeedBytesPerSec = input.minSpeedBytesPerSec ?? DEFAULT_LOW_SPEED_LIMIT_BYTES_PER_SEC;
  const lowSpeedDurationMs = input.lowSpeedDurationMs ?? DEFAULT_LOW_SPEED_TIME_MS;
  const maxResumeAttempts = Math.max(0, Math.min(8, input.maxResumeAttempts ?? DEFAULT_MAX_RESUME_ATTEMPTS));
  const slowRouteThresholdBps = input.slowRouteThresholdBytesPerSec ?? DEFAULT_SLOW_ROUTE_THRESHOLD_BPS;
  const slowRouteWindowMs = input.slowRouteWindowMs ?? DEFAULT_SLOW_ROUTE_WINDOW_MS;
  const minRemainingForSwitch = input.minRemainingBytesForSwitch ?? DEFAULT_MIN_REMAINING_BYTES_FOR_SWITCH;
  const minSwitchGainRatio = input.minSwitchGainRatio ?? DEFAULT_SWITCH_GAIN_RATIO;
  const minAlternateBps = input.minAlternateSpeedBytesPerSec ?? DEFAULT_MIN_ALTERNATE_BPS;
  const reprobeCooldownMs = input.reprobeCooldownMs ?? DEFAULT_REPROBE_COOLDOWN_MS;
  const maxMidSwitches = Math.max(0, input.maxMidTransferSwitches ?? DEFAULT_MAX_MID_TRANSFER_SWITCHES);

  let orderedSources = uniqueSources;
  if (shouldProbe && uniqueSources.length > 1) {
    const ranked = await rankDownloadSources(uniqueSources, {
      expectedSizeBytes: input.expectedSizeBytes,
      probeBytes: input.probeBytes,
      timeoutMs: input.probeTimeoutMs,
      earlyFinishGraceMs: input.probeEarlyFinishGraceMs,
      earlyFinishMinBps: input.probeEarlyFinishMinBps,
      fetchImpl,
    });
    orderedSources = ranked.map((r) => r.source);
  }

  const partPath = `${input.destination}.part`;
  await fs.promises.mkdir(path.dirname(input.destination), { recursive: true });
  await fs.promises.rm(input.destination, { force: true });
  await fs.promises.rm(partPath, { force: true });

  let fileHandle: fs.promises.FileHandle | null = null;
  try {
    fileHandle = await fs.promises.open(partPath, 'wx', 0o600);

    let offset = 0;
    let expectedTotalBytes: number | null = input.expectedSizeBytes && input.expectedSizeBytes > 0 ? input.expectedSizeBytes : null;
    let strongEtag: string | null = null;
    let sha256 = input.expectedSha256 ? crypto.createHash('sha256') : null;
    let sha512 = input.expectedSha512Integrity ? crypto.createHash('sha512') : null;

    const resetFromZero = async () => {
      await fileHandle!.truncate(0);
      offset = 0;
      expectedTotalBytes = input.expectedSizeBytes && input.expectedSizeBytes > 0 ? input.expectedSizeBytes : null;
      strongEtag = null;
      sha256 = input.expectedSha256 ? crypto.createHash('sha256') : null;
      sha512 = input.expectedSha512Integrity ? crypto.createHash('sha512') : null;
    };

    const queue: DownloadSourceSpec[] = [...orderedSources];
    const failedUrls = new Set<string>();
    let switchesUsed = 0;
    let switched = false;
    let lastError: unknown;
    let completedSource: DownloadSourceSpec | null = null;

    while (queue.length > 0 && !completedSource) {
      const activeSource = queue.shift()!;
      const alternates = shouldProbe && switchesUsed < maxMidSwitches
        ? uniqueSources.filter((s) => s.url !== activeSource.url && !failedUrls.has(s.url))
        : [];
      let switchedFromCurrent = false;

      for (let attempt = 0; attempt <= maxResumeAttempts; attempt += 1) {
        const controller = new AbortController();
        const connectTimeoutMs = activeSource.connectTimeoutMs ?? 15_000;
        const connectTimer = setTimeout(
          () => controller.abort(new TransferRetryableError(`Connection timed out after ${connectTimeoutMs}ms.`)),
          connectTimeoutMs,
        );
        connectTimer.unref?.();
        let idleTimer: NodeJS.Timeout | null = null;
        let lowSpeedTimer: NodeJS.Timeout | null = null;
        let slowRouteTimer: NodeJS.Timeout | null = null;
        let reader: ReadableStreamDefaultReader<Uint8Array> | null = null;

        try {
          const headers: Record<string, string> = {};
          if (offset > 0) {
            headers.Range = `bytes=${offset}-`;
            if (strongEtag) {
              headers['If-Range'] = strongEtag;
            }
          }

          const response = await fetchImpl(activeSource.url, {
            ...(Object.keys(headers).length > 0 ? { headers } : {}),
            signal: controller.signal,
            ...(activeSource.redirect ? { redirect: activeSource.redirect } : {}),
          });
          clearTimeout(connectTimer);

          if (offset > 0 && response.status === 206) {
            const parsedRange = parseContentRangeHeader(response.headers.get('content-range'));
            if (!parsedRange || parsedRange.start !== offset) {
              await response.body?.cancel().catch(() => {});
              throw new TransferFatalError(
                `Invalid HTTP 206 Content-Range '${response.headers.get('content-range') ?? ''}' for resume offset ${offset}.`,
              );
            }
            if (parsedRange.total !== null) {
              if (expectedTotalBytes !== null && parsedRange.total !== expectedTotalBytes) {
                await response.body?.cancel().catch(() => {});
                await resetFromZero();
                throw new TransferRetryableError(
                  'Remote archive size changed during HTTP Range resume; restarting from byte 0.',
                );
              }
              expectedTotalBytes = parsedRange.total;
            }
          } else if (response.status === 200) {
            if (offset > 0) {
              await resetFromZero();
            }
            expectedTotalBytes = parsePositiveContentLength(response.headers.get('content-length')) ?? expectedTotalBytes;
            const rawEtag = response.headers.get('etag')?.trim() ?? '';
            strongEtag = rawEtag && !/^W\//i.test(rawEtag) ? rawEtag : null;
          } else if (
            offset > 0
            && response.status === 416
            && expectedTotalBytes !== null
            && offset === expectedTotalBytes
          ) {
            await response.body?.cancel().catch(() => {});
            completedSource = activeSource;
            break;
          } else {
            await response.body?.cancel().catch(() => {});
            if (isRetryableHttpStatus(response.status)) {
              throw new TransferRetryableError(`Archive download failed with HTTP ${response.status}.`);
            }
            throw new TransferFatalError(`Archive download failed with HTTP ${response.status}.`);
          }

          if (!response.body) {
            throw new TransferFatalError(`Archive download failed with empty HTTP ${response.status} body.`);
          }

          reader = response.body.getReader();
          const activeReader = reader;
          controller.signal.addEventListener(
            'abort',
            () => {
              void activeReader.cancel(controller.signal.reason).catch(() => {});
            },
            { once: true },
          );

          idleTimer = setTimeout(
            () => controller.abort(new TransferRetryableError('Archive transfer stopped making progress.')),
            idleTimeoutMs,
          );
          idleTimer.unref?.();

          const enableLowSpeedGuard = minSpeedBytesPerSec > 0 && lowSpeedDurationMs > 0;
          const enableSlowRouteSwitch = alternates.length > 0 && slowRouteThresholdBps > 0 && slowRouteWindowMs > 0;
          const attemptStartedAt = performance.now();
          let attemptBytes = 0;
          const speedSamples: Array<{ ts: number; bytes: number }> = [{ ts: attemptStartedAt, bytes: 0 }];
          const slowSamples: Array<{ ts: number; bytes: number }> = [{ ts: attemptStartedAt, bytes: 0 }];
          let probingAlternates = false;
          let lastAlternateProbeAt = 0;

          const checkLowSpeed = (now: number) => {
            if (!enableLowSpeedGuard || controller.signal.aborted) return;
            while (speedSamples.length >= 2 && speedSamples[1]!.ts <= now - lowSpeedDurationMs) {
              speedSamples.shift();
            }
            const tail = speedSamples[speedSamples.length - 1]!;
            if (now - tail.ts >= 5) {
              speedSamples.push({ ts: now, bytes: attemptBytes });
            } else {
              tail.bytes = attemptBytes;
            }
            if (now - attemptStartedAt < lowSpeedDurationMs) return;
            const anchor = speedSamples[0]!;
            const windowSec = (now - anchor.ts) / 1000;
            if (windowSec <= 0) return;
            const speedBps = (attemptBytes - anchor.bytes) / windowSec;
            if (speedBps < minSpeedBytesPerSec) {
              controller.abort(
                new TransferRetryableError(
                  `Archive transfer stalled at ${Math.round(speedBps)} B/s (below ${minSpeedBytesPerSec} B/s for ${lowSpeedDurationMs}ms).`,
                ),
              );
            }
          };

          const checkSlowRouteSwitch = (now: number) => {
            if (!enableSlowRouteSwitch || controller.signal.aborted) return;
            while (slowSamples.length >= 2 && slowSamples[1]!.ts <= now - slowRouteWindowMs) {
              slowSamples.shift();
            }
            const tail = slowSamples[slowSamples.length - 1]!;
            if (now - tail.ts >= 25) {
              slowSamples.push({ ts: now, bytes: attemptBytes });
            } else {
              tail.bytes = attemptBytes;
            }
            if (now - attemptStartedAt < slowRouteWindowMs) return;
            const remaining = expectedTotalBytes !== null ? expectedTotalBytes - offset : null;
            if (remaining !== null && remaining < minRemainingForSwitch) return;
            const anchor = slowSamples[0]!;
            const windowSec = (now - anchor.ts) / 1000;
            if (windowSec <= 0) return;
            const sustainedBps = (attemptBytes - anchor.bytes) / windowSec;
            if (sustainedBps >= slowRouteThresholdBps) return;
            if (probingAlternates) return;
            if (lastAlternateProbeAt > 0 && now - lastAlternateProbeAt < reprobeCooldownMs) return;

            probingAlternates = true;
            lastAlternateProbeAt = now;
            void probeSourcesInternal(alternates, {
              expectedSizeBytes: expectedTotalBytes ?? input.expectedSizeBytes,
              probeBytes: input.probeBytes,
              timeoutMs: input.probeTimeoutMs,
              earlyFinishGraceMs: input.probeEarlyFinishGraceMs,
              earlyFinishMinBps: input.probeEarlyFinishMinBps,
              fetchImpl,
            }).then((rankedAlternates) => {
              if (controller.signal.aborted) return;
              const best = rankedAlternates.find((item) => item.ok && item.effectiveBps > 0);
              if (!best) return;
              if (best.effectiveBps >= minAlternateBps && best.effectiveBps >= sustainedBps * minSwitchGainRatio) {
                controller.abort(new TransferSwitchSourceError(best.source, best.effectiveBps, sustainedBps));
              }
            }).catch(() => {}).finally(() => {
              probingAlternates = false;
            });
          };

          if (enableLowSpeedGuard) {
            const pollMs = Math.max(15, Math.min(250, Math.floor(lowSpeedDurationMs / 4)));
            lowSpeedTimer = setInterval(() => checkLowSpeed(performance.now()), pollMs);
            lowSpeedTimer.unref?.();
          }
          if (enableSlowRouteSwitch) {
            const pollMs = Math.max(25, Math.min(500, Math.floor(slowRouteWindowMs / 4)));
            slowRouteTimer = setInterval(() => checkSlowRouteSwitch(performance.now()), pollMs);
            slowRouteTimer.unref?.();
          }

          for (;;) {
            const { done, value } = await readNextChunkWithAbort(activeReader, controller.signal);
            if (done) {
              if (controller.signal.aborted) {
                throw controller.signal.reason instanceof Error
                  ? controller.signal.reason
                  : new TransferRetryableError('Archive transfer aborted.');
              }
              break;
            }
            if (!value || value.byteLength === 0) continue;
            idleTimer.refresh();

            if (expectedTotalBytes !== null && offset + value.byteLength > expectedTotalBytes) {
              throw new TransferFatalError(
                `Archive stream exceeded declared Content-Length (${offset + value.byteLength} > ${expectedTotalBytes}).`,
              );
            }

            let chunkPos = 0;
            while (chunkPos < value.byteLength) {
              const { bytesWritten } = await fileHandle.write(
                value,
                chunkPos,
                value.byteLength - chunkPos,
                offset + chunkPos,
              );
              if (bytesWritten <= 0) {
                throw new TransferFatalError('Failed to write downloaded archive chunk to staging file.');
              }
              chunkPos += bytesWritten;
            }

            sha256?.update(value);
            sha512?.update(value);
            offset += value.byteLength;
            attemptBytes += value.byteLength;
            const now = performance.now();
            checkLowSpeed(now);
            checkSlowRouteSwitch(now);
          }

          if (expectedTotalBytes !== null && offset < expectedTotalBytes) {
            throw new TransferRetryableError(
              `Archive stream ended prematurely at ${offset}/${expectedTotalBytes} bytes.`,
            );
          }

          completedSource = activeSource;
          break;
        } catch (attemptErr) {
          const normalizedErr =
            controller.signal.aborted && controller.signal.reason instanceof Error
              ? controller.signal.reason
              : attemptErr;
          if (normalizedErr instanceof TransferSwitchSourceError) {
            switchesUsed += 1;
            switched = true;
            // Clear origin-specific ETag before cross-origin HTTP Range resume on the faster target source.
            strongEtag = null;
            const rest = queue.filter((s) => s.url !== normalizedErr.targetSource.url && s.url !== activeSource.url);
            queue.splice(0, queue.length, normalizedErr.targetSource, ...rest, activeSource);
            switchedFromCurrent = true;
            break;
          }
          if (attempt < maxResumeAttempts && isRetryableTransferFailure(normalizedErr)) {
            const waitMs = input.retryDelayMs ?? 200 * (attempt + 1);
            if (waitMs > 0) {
              await delay(waitMs);
            }
            continue;
          }
          lastError = normalizedErr;
          failedUrls.add(activeSource.url);
          strongEtag = null;
          break;
        } finally {
          clearTimeout(connectTimer);
          if (idleTimer) clearTimeout(idleTimer);
          if (lowSpeedTimer) clearInterval(lowSpeedTimer);
          if (slowRouteTimer) clearInterval(slowRouteTimer);
          controller.abort();
        }
      }

      if (switchedFromCurrent || completedSource) {
        continue;
      }
    }

    if (!completedSource) {
      throw (lastError instanceof Error ? lastError : new TransferFatalError('Failed to download verified archive from all sources.'));
    }

    await fileHandle.close();
    fileHandle = null;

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

    await fs.promises.rename(partPath, input.destination);
    return {
      sourceUrl: completedSource.url,
      sourceLabel: completedSource.label ?? 'upstream',
      switched,
    };
  } catch (error) {
    if (fileHandle) {
      await fileHandle.close().catch(() => {});
      fileHandle = null;
    }
    await fs.promises.rm(partPath, { force: true }).catch(() => {});
    await fs.promises.rm(input.destination, { force: true }).catch(() => {});
    throw error;
  }
}

export async function streamVerifiedDownload(input: StreamVerifiedDownloadOptions): Promise<void> {
  await streamVerifiedDownloadFromSources({
    sources: [{ url: input.url, connectTimeoutMs: input.connectTimeoutMs, redirect: input.redirect }],
    destination: input.destination,
    expectedSha256: input.expectedSha256,
    expectedSha512Integrity: input.expectedSha512Integrity,
    probeSources: false,
    idleTimeoutMs: input.idleTimeoutMs,
    minSpeedBytesPerSec: input.minSpeedBytesPerSec,
    lowSpeedDurationMs: input.lowSpeedDurationMs,
    maxResumeAttempts: input.maxResumeAttempts,
    retryDelayMs: input.retryDelayMs,
    fetchImpl: input.fetchImpl,
  });
}
