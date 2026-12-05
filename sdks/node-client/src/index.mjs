import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';

export const REQUEST_SCHEMA_VERSION = 'opl-package-app-contribution-request.v1';
export const RESPONSE_SCHEMA_VERSION = 'opl-package-app-contribution-response.v1';
export const DEFAULT_MAX_CONTAINED_BYTES = 1024 * 1024;
const MAX_STDIN_JSON_BYTES = 16 * 1024 * 1024;

export class AppContributionError extends Error {
  constructor(message, { reasonCode = 'app_contribution_invalid', code = 'INVALID_CONTRIBUTION_INPUT' } = {}) {
    super(message);
    this.name = 'AppContributionError';
    this.reasonCode = reasonCode;
    this.code = code;
  }
}

export function sha256Bytes(data) {
  const buf = Buffer.isBuffer(data) ? data : Buffer.from(String(data), 'utf8');
  return `sha256:${crypto.createHash('sha256').update(buf).digest('hex')}`;
}

export function sha256File(filePath) {
  const bytes = fs.readFileSync(filePath);
  return crypto.createHash('sha256').update(bytes).digest('hex');
}

export function isWithinDirectory(rootDir, targetPath) {
  const rel = path.relative(rootDir, targetPath);
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
}

export function resolveRealDirectory(dirPath) {
  if (typeof dirPath !== 'string') return null;
  const trimmed = dirPath.trim();
  if (!trimmed || trimmed.includes('\0')) return null;
  const resolved = path.resolve(trimmed);
  if (!fs.existsSync(resolved)) return null;
  try {
    const real = fs.realpathSync(resolved);
    return fs.statSync(real).isDirectory() ? real : null;
  } catch {
    return null;
  }
}

function unwrapRootDir(rootOrResult) {
  if (typeof rootOrResult === 'string') return rootOrResult;
  if (rootOrResult && typeof rootOrResult === 'object' && typeof rootOrResult.workspaceRoot === 'string') {
    return rootOrResult.workspaceRoot;
  }
  return '';
}

function canonicalizeWithNearestExistingAncestor(targetPath) {
  const absolute = path.resolve(targetPath);
  const missingSegments = [];
  let cursor = absolute;
  while (!fs.existsSync(cursor)) {
    const parent = path.dirname(cursor);
    if (parent === cursor) return null;
    missingSegments.unshift(path.basename(cursor));
    cursor = parent;
  }
  try {
    const realExisting = fs.realpathSync(cursor);
    if (missingSegments.length > 0 && !fs.statSync(realExisting).isDirectory()) {
      return null;
    }
    return path.join(realExisting, ...missingSegments);
  } catch {
    return null;
  }
}

export function resolveContainedPath(rootDir, targetPath, { mustExist = false, disallowRoot = false } = {}) {
  if (typeof targetPath !== 'string' || !targetPath || targetPath.includes('\0')) return null;
  const realRoot = resolveRealDirectory(unwrapRootDir(rootDir));
  if (!realRoot) return null;
  const candidate = path.isAbsolute(targetPath) ? path.resolve(targetPath) : path.resolve(realRoot, targetPath);
  if (mustExist) {
    if (!fs.existsSync(candidate)) return null;
    try {
      const realTarget = fs.realpathSync(candidate);
      if (disallowRoot && realTarget === realRoot) return null;
      return isWithinDirectory(realRoot, realTarget) ? realTarget : null;
    } catch {
      return null;
    }
  }
  const canonicalCandidate = canonicalizeWithNearestExistingAncestor(candidate);
  if (!canonicalCandidate) return null;
  if (disallowRoot && canonicalCandidate === realRoot) return null;
  return isWithinDirectory(realRoot, canonicalCandidate) ? canonicalCandidate : null;
}

export function readContainedJson(rootOrPath, targetOrOptions = {}, maybeOptions = {}) {
  const isTwoPathCall = typeof targetOrOptions === 'string';
  const safePath = isTwoPathCall
    ? resolveContainedPath(rootOrPath, targetOrOptions, { mustExist: true, disallowRoot: true })
    : typeof rootOrPath === 'string' && fs.existsSync(rootOrPath)
      ? rootOrPath
      : null;
  const opts = isTwoPathCall
    ? (maybeOptions && typeof maybeOptions === 'object' ? maybeOptions : {})
    : (targetOrOptions && typeof targetOrOptions === 'object' && !Array.isArray(targetOrOptions) && ('maxBytes' in targetOrOptions || 'defaultValue' in targetOrOptions)
        ? targetOrOptions
        : { defaultValue: targetOrOptions });
  const fallback = 'defaultValue' in opts ? opts.defaultValue : null;
  const maxBytes = opts.maxBytes ?? DEFAULT_MAX_CONTAINED_BYTES;
  if (!safePath) return fallback;
  try {
    const stat = fs.statSync(safePath);
    if (!stat.isFile() || stat.size > maxBytes) return fallback;
    return JSON.parse(fs.readFileSync(safePath, 'utf8'));
  } catch {
    return fallback;
  }
}

export function atomicWriteJson(targetPath, payload, { rootDir = null, mode = 0o600, indent = 2 } = {}) {
  let destination = path.resolve(targetPath);
  if (rootDir !== null) {
    const parentTarget = path.dirname(targetPath);
    const resolvedParent = resolveContainedPath(rootDir, parentTarget, { mustExist: false });
    if (!resolvedParent) {
      throw new AppContributionError('Target path escapes workspace root.', {
        reasonCode: 'path_outside_workspace',
        code: 'PATH_OUTSIDE_WORKSPACE',
      });
    }
    fs.mkdirSync(resolvedParent, { recursive: true });
    const safeTarget = resolveContainedPath(rootDir, path.join(resolvedParent, path.basename(targetPath)), {
      mustExist: false,
      disallowRoot: true,
    });
    if (!safeTarget) {
      throw new AppContributionError('Target file escapes workspace root.', {
        reasonCode: 'path_outside_workspace',
        code: 'PATH_OUTSIDE_WORKSPACE',
      });
    }
    destination = safeTarget;
  } else {
    fs.mkdirSync(path.dirname(destination), { recursive: true });
  }
  const tmpFile = path.join(path.dirname(destination), `.${path.basename(destination)}.${crypto.randomUUID()}.tmp`);
  try {
    fs.writeFileSync(tmpFile, `${JSON.stringify(payload, null, indent)}\n`, { mode, flag: 'wx' });
    fs.renameSync(tmpFile, destination);
  } catch (err) {
    fs.rmSync(tmpFile, { force: true });
    throw err;
  }
  return destination;
}

export function resolveWorkspaceRoot(input = {}, { envVar = 'OPL_PROFILE_WORKSPACE' } = {}) {
  const rawExplicit = input.workspace_root ?? input.workspaceRoot ?? input.workspace_path;
  const hasExplicit = rawExplicit !== undefined && rawExplicit !== null && !(typeof rawExplicit === 'string' && rawExplicit.trim().length === 0);
  const envWorkspace = typeof process.env[envVar] === 'string' ? process.env[envVar].trim() : '';

  if (hasExplicit) {
    if (typeof rawExplicit !== 'string' || !path.isAbsolute(rawExplicit.trim())) {
      return { ok: false, reason: 'invalid_workspace_root', code: 'INVALID_WORKSPACE_ROOT', message: 'Explicit workspace root must be an absolute directory.' };
    }
    const resolvedExplicit = resolveRealDirectory(rawExplicit);
    if (!resolvedExplicit) {
      return { ok: false, reason: 'invalid_workspace_root', code: 'INVALID_WORKSPACE_ROOT', message: 'Explicit workspace root does not exist or is not a directory.' };
    }
    if (envWorkspace) {
      const resolvedEnv = resolveRealDirectory(envWorkspace);
      if (!resolvedEnv || resolvedEnv !== resolvedExplicit) {
        return { ok: false, reason: 'workspace_root_mismatch', code: 'WORKSPACE_ROOT_MISMATCH', message: 'Explicit workspace root does not match OPL_PROFILE_WORKSPACE.' };
      }
    }
    return { ok: true, workspaceRoot: resolvedExplicit };
  }

  if (envWorkspace) {
    if (!path.isAbsolute(envWorkspace)) {
      return { ok: false, reason: 'invalid_workspace_root', code: 'INVALID_WORKSPACE_ROOT', message: `${envVar} must be an absolute directory.` };
    }
    const resolvedEnv = resolveRealDirectory(envWorkspace);
    if (!resolvedEnv) {
      return { ok: false, reason: 'invalid_workspace_root', code: 'INVALID_WORKSPACE_ROOT', message: `${envVar} does not exist or is not a directory.` };
    }
    return { ok: true, workspaceRoot: resolvedEnv };
  }

  return { ok: false, reason: 'workspace_selection_required', code: 'WORKSPACE_SELECTION_REQUIRED', message: 'A registered workspace selection is required.' };
}

function parseStdinPayload(raw) {
  const trimmed = raw.trim();
  if (!trimmed) return {};
  const parsed = JSON.parse(trimmed);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new AppContributionError('Expected JSON object on stdin.');
  }
  return parsed;
}

export function readStdinJson({ maxBytes = MAX_STDIN_JSON_BYTES } = {}) {
  const chunks = [];
  let totalBytes = 0;
  const buf = Buffer.allocUnsafe(65536);
  const waitLock = new Int32Array(new SharedArrayBuffer(4));
  let retries = 0;
  while (true) {
    try {
      const bytesRead = fs.readSync(0, buf, 0, buf.length, null);
      if (bytesRead === 0) break;
      retries = 0;
      totalBytes += bytesRead;
      if (totalBytes > maxBytes) {
        throw new AppContributionError(`Stdin payload exceeds ${maxBytes} bytes limit.`, {
          reasonCode: 'payload_too_large',
          code: 'PAYLOAD_TOO_LARGE',
        });
      }
      chunks.push(Buffer.from(buf.subarray(0, bytesRead)));
    } catch (err) {
      if (err && (err.code === 'EAGAIN' || err.code === 'EWOULDBLOCK')) {
        retries += 1;
        if (retries > 500) {
          throw new AppContributionError('Timed out reading non-blocking stdin.', {
            reasonCode: 'stdin_timeout',
            code: 'STDIN_TIMEOUT',
          });
        }
        Atomics.wait(waitLock, 0, 0, 10);
        continue;
      }
      if (err && err.code === 'EOF') break;
      throw err;
    }
  }
  return parseStdinPayload(Buffer.concat(chunks, totalBytes).toString('utf8'));
}

export async function readStdinJsonAsync({ maxBytes = MAX_STDIN_JSON_BYTES } = {}) {
  if (process.stdin.isTTY) return {};
  const chunks = [];
  let totalBytes = 0;
  for await (const chunk of process.stdin) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, 'utf8');
    totalBytes += buf.length;
    if (totalBytes > maxBytes) {
      throw new AppContributionError(`Stdin payload exceeds ${maxBytes} bytes limit.`, {
        reasonCode: 'payload_too_large',
        code: 'PAYLOAD_TOO_LARGE',
      });
    }
    chunks.push(buf);
  }
  return parseStdinPayload(Buffer.concat(chunks, totalBytes).toString('utf8'));
}

export function writeJsonStdout(payload) {
  process.stdout.write(`${JSON.stringify(payload)}\n`);
}

export function readyEnvelope({ packageId, data = {}, summary = '' }) {
  return {
    status: 'ready',
    package_id: packageId,
    summary,
    data,
  };
}

export function unavailableEnvelope({ packageId, reason, code = 'UNAVAILABLE' }) {
  return {
    status: 'unavailable',
    package_id: packageId,
    error: { code, message: reason },
  };
}

export function actionResponseEnvelope({ packageId, ref, ok = true, result = {}, error = undefined, operation = 'execute' }) {
  return {
    schema_version: RESPONSE_SCHEMA_VERSION,
    package_id: packageId,
    operation,
    ref,
    ok: Boolean(ok),
    ...(ok ? { result } : error ? { error } : {}),
  };
}

export async function runContributionCli(packageId, handler, { unavailableReason = 'contribution_unavailable' } = {}) {
  try {
    const request = await readStdinJsonAsync();
    const out = await handler(request);
    writeJsonStdout(out);
    return 0;
  } catch (err) {
    const reason = err instanceof AppContributionError ? err.reasonCode : unavailableReason;
    writeJsonStdout({
      state: 'unavailable',
      status: 'unavailable',
      package_id: packageId,
      reason,
      message: err instanceof Error ? err.message : String(err),
    });
    return 0;
  }
}
