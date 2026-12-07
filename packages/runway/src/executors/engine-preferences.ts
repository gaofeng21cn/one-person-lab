import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export type EngineSourceMode = 'managed' | 'external';

export interface EnginePreferences {
  readonly schema: 'opl_engine_preferences.v1';
  readonly engine_source: EngineSourceMode;
  readonly auto_update_engines: boolean;
  readonly updated_at: string;
}

function resolveHomeDir(env: NodeJS.ProcessEnv = process.env): string {
  return env.HOME?.trim() || env.USERPROFILE?.trim() || os.homedir();
}

export function resolveEnginePreferencesStateDir(
  env: NodeJS.ProcessEnv = process.env,
  explicitStateDir?: string,
): string {
  if (explicitStateDir?.trim()) {
    return path.resolve(explicitStateDir.trim());
  }
  if (env.OPL_STATE_DIR?.trim()) {
    return path.resolve(env.OPL_STATE_DIR.trim());
  }
  if (env.OPL_DATA_DIR?.trim()) {
    return path.join(path.resolve(env.OPL_DATA_DIR.trim()), 'opl', 'state');
  }
  const home = resolveHomeDir(env);
  if (process.platform === 'darwin') {
    return path.join(home, 'Library', 'Application Support', 'OPL', 'state');
  }
  if (process.platform === 'win32') {
    const localAppData = env.LOCALAPPDATA?.trim() || path.join(home, 'AppData', 'Local');
    return path.join(localAppData, 'OPL', 'state');
  }
  const xdgState = env.XDG_STATE_HOME?.trim() || path.join(home, '.local', 'state');
  return path.join(xdgState, 'opl');
}

export function enginePreferencesFilePath(
  env: NodeJS.ProcessEnv = process.env,
  explicitStateDir?: string,
): string {
  return path.join(resolveEnginePreferencesStateDir(env, explicitStateDir), 'engine-preferences.json');
}

export function readEnginePreferences(
  env: NodeJS.ProcessEnv = process.env,
  explicitStateDir?: string,
): EnginePreferences {
  const envSource = env.OPL_ENGINE_SOURCE?.trim().toLowerCase();
  const envAutoUpdate = env.OPL_AUTO_UPDATE_ENGINES?.trim().toLowerCase();

  let fileSource: EngineSourceMode | undefined;
  let fileAutoUpdate: boolean | undefined;
  let updatedAt = new Date(0).toISOString();

  const filePath = enginePreferencesFilePath(env, explicitStateDir);
  try {
    const st = fs.lstatSync(filePath, { throwIfNoEntry: false });
    if (st?.isFile() && !st.isSymbolicLink()) {
      const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8')) as Partial<EnginePreferences>;
      if (parsed?.engine_source === 'managed' || parsed?.engine_source === 'external') {
        fileSource = parsed.engine_source;
      }
      if (typeof parsed?.auto_update_engines === 'boolean') {
        fileAutoUpdate = parsed.auto_update_engines;
      }
      if (typeof parsed?.updated_at === 'string' && parsed.updated_at.trim()) {
        updatedAt = parsed.updated_at.trim();
      }
    }
  } catch {
    // Fall back cleanly to Managed-First defaults.
  }

  const resolvedSource: EngineSourceMode =
    envSource === 'external'
      ? 'external'
      : envSource === 'managed'
        ? 'managed'
        : (fileSource ?? 'managed');

  const resolvedAutoUpdate: boolean =
    envAutoUpdate === '0' || envAutoUpdate === 'false'
      ? false
      : envAutoUpdate === '1' || envAutoUpdate === 'true'
        ? true
        : (fileAutoUpdate ?? true);

  return {
    schema: 'opl_engine_preferences.v1',
    engine_source: resolvedSource,
    auto_update_engines: resolvedAutoUpdate,
    updated_at: updatedAt,
  };
}

export function writeEnginePreferences(
  patch: {
    readonly engine_source?: EngineSourceMode;
    readonly auto_update_engines?: boolean;
  },
  env: NodeJS.ProcessEnv = process.env,
  explicitStateDir?: string,
): EnginePreferences {
  const current = readEnginePreferences(env, explicitStateDir);
  const next: EnginePreferences = {
    schema: 'opl_engine_preferences.v1',
    engine_source:
      patch.engine_source === 'external' || patch.engine_source === 'managed'
        ? patch.engine_source
        : current.engine_source,
    auto_update_engines:
      typeof patch.auto_update_engines === 'boolean'
        ? patch.auto_update_engines
        : current.auto_update_engines,
    updated_at: new Date().toISOString(),
  };

  const filePath = enginePreferencesFilePath(env, explicitStateDir);
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.${process.pid}.${crypto.randomUUID().slice(0, 8)}.tmp`;
  try {
    fs.writeFileSync(tmpPath, `${JSON.stringify(next, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
    fs.renameSync(tmpPath, filePath);
  } finally {
    fs.rmSync(tmpPath, { force: true });
  }
  return next;
}

interface ParsedLooseSemver {
  readonly major: number;
  readonly minor: number;
  readonly patch: number;
  readonly prerelease: readonly (number | string)[];
}

function parseLooseSemver(raw: string | null | undefined): ParsedLooseSemver | null {
  if (!raw || typeof raw !== 'string') return null;
  const cleaned = raw.trim().split(',')[0]?.trim().replace(/^v/i, '') ?? '';
  const match = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/.exec(cleaned);
  if (!match) return null;
  const major = Number.parseInt(match[1]!, 10);
  const minor = Number.parseInt(match[2]!, 10);
  const patch = Number.parseInt(match[3]!, 10);
  if (!Number.isSafeInteger(major) || !Number.isSafeInteger(minor) || !Number.isSafeInteger(patch)) {
    return null;
  }
  const prerelease = match[4]
    ? match[4].split('.').map((part) => (/^\d+$/.test(part) ? Number.parseInt(part, 10) : part))
    : [];
  return { major, minor, patch, prerelease };
}

/**
 * Returns > 0 if `a > b`, < 0 if `a < b`, and 0 if equal or unparseable-equal.
 */
export function compareLooseSemver(a: string | null | undefined, b: string | null | undefined): number {
  const pa = parseLooseSemver(a);
  const pb = parseLooseSemver(b);
  if (!pa && !pb) return String(a ?? '').localeCompare(String(b ?? ''));
  if (pa && !pb) return 1;
  if (!pa && pb) return -1;
  if (pa!.major !== pb!.major) return pa!.major - pb!.major;
  if (pa!.minor !== pb!.minor) return pa!.minor - pb!.minor;
  if (pa!.patch !== pb!.patch) return pa!.patch - pb!.patch;

  // Release beats prerelease
  if (pa!.prerelease.length === 0 && pb!.prerelease.length === 0) return 0;
  if (pa!.prerelease.length === 0) return 1;
  if (pb!.prerelease.length === 0) return -1;

  const len = Math.max(pa!.prerelease.length, pb!.prerelease.length);
  for (let i = 0; i < len; i += 1) {
    const idA = pa!.prerelease[i];
    const idB = pb!.prerelease[i];
    if (idA === undefined) return -1;
    if (idB === undefined) return 1;
    if (idA === idB) continue;
    if (typeof idA === 'number' && typeof idB === 'number') return idA - idB;
    if (typeof idA === 'number') return -1;
    if (typeof idB === 'number') return 1;
    return idA < idB ? -1 : 1;
  }
  return 0;
}
