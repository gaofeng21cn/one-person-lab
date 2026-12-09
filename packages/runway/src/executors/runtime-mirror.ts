import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

export const DEFAULT_MIRROR_CONNECT_TIMEOUT_MS = 8_000;
export const DEFAULT_TRANSFER_IDLE_TIMEOUT_MS = 60_000;
export const DEFAULT_LOW_SPEED_LIMIT_BYTES_PER_SEC = 16 * 1024;
export const DEFAULT_LOW_SPEED_TIME_MS = 15_000;
export const DEFAULT_MAX_RESUME_ATTEMPTS = 2;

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

export async function streamVerifiedDownload(input: StreamVerifiedDownloadOptions): Promise<void> {
  const fetchImpl = input.fetchImpl ?? fetch;
  const connectTimeoutMs = input.connectTimeoutMs ?? 15_000;
  const idleTimeoutMs = input.idleTimeoutMs ?? DEFAULT_TRANSFER_IDLE_TIMEOUT_MS;
  const minSpeedBytesPerSec = input.minSpeedBytesPerSec ?? DEFAULT_LOW_SPEED_LIMIT_BYTES_PER_SEC;
  const lowSpeedDurationMs = input.lowSpeedDurationMs ?? DEFAULT_LOW_SPEED_TIME_MS;
  const maxResumeAttempts = Math.max(0, Math.min(8, input.maxResumeAttempts ?? DEFAULT_MAX_RESUME_ATTEMPTS));
  const partPath = `${input.destination}.part`;

  await fs.promises.mkdir(path.dirname(input.destination), { recursive: true });
  await fs.promises.rm(input.destination, { force: true });
  await fs.promises.rm(partPath, { force: true });

  let fileHandle: fs.promises.FileHandle | null = null;
  try {
    fileHandle = await fs.promises.open(partPath, 'wx', 0o600);

    let offset = 0;
    let expectedTotalBytes: number | null = null;
    let strongEtag: string | null = null;
    let sha256 = input.expectedSha256 ? crypto.createHash('sha256') : null;
    let sha512 = input.expectedSha512Integrity ? crypto.createHash('sha512') : null;

    const resetFromZero = async () => {
      await fileHandle!.truncate(0);
      offset = 0;
      expectedTotalBytes = null;
      strongEtag = null;
      sha256 = input.expectedSha256 ? crypto.createHash('sha256') : null;
      sha512 = input.expectedSha512Integrity ? crypto.createHash('sha512') : null;
    };

    for (let attempt = 0; attempt <= maxResumeAttempts; attempt += 1) {
      const controller = new AbortController();
      const connectTimer = setTimeout(
        () => controller.abort(new TransferRetryableError(`Connection timed out after ${connectTimeoutMs}ms.`)),
        connectTimeoutMs,
      );
      connectTimer.unref?.();
      let idleTimer: NodeJS.Timeout | null = null;
      let lowSpeedTimer: NodeJS.Timeout | null = null;
      let reader: ReadableStreamDefaultReader<Uint8Array> | null = null;

      try {
        const headers: Record<string, string> = {};
        if (offset > 0) {
          headers.Range = `bytes=${offset}-`;
          if (strongEtag) {
            headers['If-Range'] = strongEtag;
          }
        }

        const response = await fetchImpl(input.url, {
          ...(Object.keys(headers).length > 0 ? { headers } : {}),
          signal: controller.signal,
          ...(input.redirect ? { redirect: input.redirect } : {}),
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
          expectedTotalBytes = parsePositiveContentLength(response.headers.get('content-length'));
          const rawEtag = response.headers.get('etag')?.trim() ?? '';
          strongEtag = rawEtag && !/^W\//i.test(rawEtag) ? rawEtag : null;
        } else if (
          offset > 0
          && response.status === 416
          && expectedTotalBytes !== null
          && offset === expectedTotalBytes
        ) {
          await response.body?.cancel().catch(() => {});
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
        const attemptStartedAt = performance.now();
        let attemptBytes = 0;
        const speedSamples: Array<{ ts: number; bytes: number }> = [{ ts: attemptStartedAt, bytes: 0 }];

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

        if (enableLowSpeedGuard) {
          const pollMs = Math.max(15, Math.min(250, Math.floor(lowSpeedDurationMs / 4)));
          lowSpeedTimer = setInterval(() => checkLowSpeed(performance.now()), pollMs);
          lowSpeedTimer.unref?.();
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
          checkLowSpeed(performance.now());
        }

        if (expectedTotalBytes !== null && offset < expectedTotalBytes) {
          throw new TransferRetryableError(
            `Archive stream ended prematurely at ${offset}/${expectedTotalBytes} bytes.`,
          );
        }

        // Transfer finished cleanly.
        break;
      } catch (attemptErr) {
        const normalizedErr =
          controller.signal.aborted && controller.signal.reason instanceof Error
            ? controller.signal.reason
            : attemptErr;
        if (attempt < maxResumeAttempts && isRetryableTransferFailure(normalizedErr)) {
          const waitMs = input.retryDelayMs ?? 200 * (attempt + 1);
          if (waitMs > 0) {
            await delay(waitMs);
          }
          continue;
        }
        throw normalizedErr;
      } finally {
        clearTimeout(connectTimer);
        if (idleTimer) clearTimeout(idleTimer);
        if (lowSpeedTimer) clearInterval(lowSpeedTimer);
        controller.abort();
      }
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
