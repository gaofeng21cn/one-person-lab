import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { KernelError } from './errors.ts';

export interface StatePaths {
  readonly home_dir: string;
  readonly state_dir: string;
  readonly db_file: string;
  readonly run_dir: string;
  readonly lock_file: string;
  readonly session_file: string;
  readonly socket_path: string;
}

export type OplDirectoryKind = 'config' | 'data' | 'state' | 'cache' | 'logs';

export interface OplAppPaths {
  readonly slug: string;
  readonly home_dir: string;
  readonly config_dir: string;
  readonly data_dir: string;
  readonly state_dir: string;
  readonly cache_dir: string;
  readonly logs_dir: string;
}

export interface OplMigrationReceipt {
  readonly schema_version: 1;
  readonly slug: string;
  readonly kind: OplDirectoryKind;
  readonly source_paths: readonly string[];
  readonly destination_path: string;
  readonly migrated_entries: number;
  readonly migrated_bytes: number;
  readonly compatibility_symlink_created: boolean;
  readonly adopted_at: string;
}

export const OPL_MIGRATION_RECEIPT_FILENAME = 'migration-receipt.json';
export const DEFAULT_OPL_LOG_RETENTION_DAYS = 7;
export const DEFAULT_OPL_MAX_LOG_BYTES = 50 * 1024 * 1024;

export const FAMILY_LEGACY_ALIASES: Readonly<
  Record<string, { readonly kind: OplDirectoryKind; readonly relativePaths: readonly string[]; readonly symlink: boolean }>
> = Object.freeze({
  'iphone-steward': { kind: 'data', relativePaths: ['Library/Application Support/iPhone App Steward'], symlink: false },
  'opl-photo-restore': { kind: 'data', relativePaths: ['Library/Application Support/agent-old-photo-workflow'], symlink: false },
  'u60-pro-companion': { kind: 'data', relativePaths: ['Library/Application Support/u60-pro-enhanced'], symlink: false },
});

const TEST_CONTEXT_ENV_KEYS = [
  'NODE_TEST_CONTEXT',
  'JEST_WORKER_ID',
  'VITEST_WORKER_ID',
] as const;

export function sanitizeOplAppSlug(slug: string): string {
  const cleaned = String(slug ?? '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '');
  return cleaned || 'opl-app';
}

export function resolveOplAppPaths(
  slug: string,
  options: {
    readonly homeDir?: string;
    readonly bundleId?: string;
    readonly env?: NodeJS.ProcessEnv;
    readonly platform?: NodeJS.Platform;
  } = {},
): OplAppPaths {
  const normalized = sanitizeOplAppSlug(slug);
  const env = options.env ?? process.env;
  const platform = options.platform ?? process.platform;
  const homeDir = options.homeDir?.trim() || env.HOME?.trim() || os.homedir();
  const oplHome = env.OPL_HOME?.trim();

  const familySupportRoot = oplHome
    ? path.resolve(oplHome)
    : platform === 'darwin'
      ? path.join(homeDir, 'Library', 'Application Support', 'OPL')
      : platform === 'win32'
        ? path.join(env.APPDATA?.trim() || path.join(homeDir, 'AppData', 'Roaming'), 'OPL')
        : path.join(env.XDG_DATA_HOME?.trim() || path.join(homeDir, '.local', 'share'), 'opl');

  const configDir = env.OPL_CONFIG_HOME?.trim()
    ? path.join(path.resolve(env.OPL_CONFIG_HOME.trim()), normalized)
    : platform === 'darwin' || platform === 'win32'
      ? path.join(familySupportRoot, 'config', normalized)
      : path.join(env.XDG_CONFIG_HOME?.trim() || path.join(homeDir, '.config'), 'opl', normalized);

  const dataDir = env.OPL_DATA_HOME?.trim()
    ? path.join(path.resolve(env.OPL_DATA_HOME.trim()), normalized)
    : platform === 'darwin' || platform === 'win32'
      ? path.join(familySupportRoot, 'data', normalized)
      : path.join(env.XDG_DATA_HOME?.trim() || path.join(homeDir, '.local', 'share'), 'opl', normalized);

  const stateDir = env.OPL_STATE_HOME?.trim()
    ? path.join(path.resolve(env.OPL_STATE_HOME.trim()), normalized)
    : platform === 'darwin'
      ? path.join(familySupportRoot, 'state', normalized)
      : platform === 'win32'
        ? path.join(env.LOCALAPPDATA?.trim() || path.join(homeDir, 'AppData', 'Local'), 'OPL', 'state', normalized)
        : path.join(env.XDG_STATE_HOME?.trim() || path.join(homeDir, '.local', 'state'), 'opl', normalized);

  const bundleId = options.bundleId?.trim() || `com.onepersonlab.${normalized}`;
  const cacheDir = env.OPL_CACHE_HOME?.trim()
    ? path.join(path.resolve(env.OPL_CACHE_HOME.trim()), normalized)
    : platform === 'darwin'
      ? path.join(homeDir, 'Library', 'Caches', bundleId)
      : platform === 'win32'
        ? path.join(env.LOCALAPPDATA?.trim() || path.join(homeDir, 'AppData', 'Local'), 'OPL', 'Caches', normalized)
        : path.join(env.XDG_CACHE_HOME?.trim() || path.join(homeDir, '.cache'), 'opl', normalized);

  const logsDir = env.OPL_LOG_HOME?.trim()
    ? path.join(path.resolve(env.OPL_LOG_HOME.trim()), normalized)
    : platform === 'darwin'
      ? path.join(homeDir, 'Library', 'Logs', 'OPL', normalized)
      : platform === 'win32'
        ? path.join(env.LOCALAPPDATA?.trim() || path.join(homeDir, 'AppData', 'Local'), 'OPL', 'Logs', normalized)
        : path.join(stateDir, 'logs');

  return {
    slug: normalized,
    home_dir: homeDir,
    config_dir: configDir,
    data_dir: dataDir,
    state_dir: stateDir,
    cache_dir: cacheDir,
    logs_dir: logsDir,
  };
}

function appDirForKind(appPaths: OplAppPaths, kind: OplDirectoryKind): string {
  switch (kind) {
    case 'config':
      return appPaths.config_dir;
    case 'data':
      return appPaths.data_dir;
    case 'state':
      return appPaths.state_dir;
    case 'cache':
      return appPaths.cache_dir;
    case 'logs':
      return appPaths.logs_dir;
  }
}

export function ensureOplAppDir(
  slug: string,
  kind: OplDirectoryKind,
  options: Parameters<typeof resolveOplAppPaths>[1] = {},
): string {
  const appPaths = resolveOplAppPaths(slug, options);
  const dir = appDirForKind(appPaths, kind);
  fs.mkdirSync(dir, { recursive: true });
  if (kind === 'cache' && (options.platform ?? process.platform) === 'darwin' && fs.existsSync('/usr/bin/xattr')) {
    spawnSync('/usr/bin/xattr', ['-w', 'com.apple.metadata:com_apple_backup_excludeItem', 'com.apple.backupd', dir], {
      stdio: 'ignore',
    });
  }
  return dir;
}

function measureTree(root: string): { entries: number; bytes: number } {
  let entries = 0;
  let bytes = 0;
  const walk = (dir: string) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      entries += 1;
      const full = path.join(dir, entry.name);
      const st = fs.lstatSync(full);
      if (st.isDirectory() && !st.isSymbolicLink()) {
        walk(full);
      } else if (st.isFile()) {
        bytes += st.size;
      }
    }
  };
  walk(root);
  return { entries, bytes };
}

function mergeTree(source: string, destination: string): void {
  fs.mkdirSync(destination, { recursive: true });
  for (const entry of fs.readdirSync(source, { withFileTypes: true })) {
    const src = path.join(source, entry.name);
    const dst = path.join(destination, entry.name);
    let dstExists = false;
    try {
      fs.lstatSync(dst);
      dstExists = true;
    } catch {
      dstExists = false;
    }
    if (!dstExists) {
      fs.renameSync(src, dst);
      continue;
    }
    const srcStat = fs.lstatSync(src);
    const dstStat = fs.lstatSync(dst);
    if (srcStat.isDirectory() && !srcStat.isSymbolicLink() && dstStat.isDirectory() && !dstStat.isSymbolicLink()) {
      mergeTree(src, dst);
      if (fs.readdirSync(src).length === 0) {
        fs.rmdirSync(src);
      }
    }
  }
}

export function adoptOplLegacyDirectory(
  slug: string,
  options: {
    readonly kind?: OplDirectoryKind;
    readonly legacyRelativePaths?: readonly string[];
    readonly createCompatibilitySymlink?: boolean;
    readonly homeDir?: string;
    readonly env?: NodeJS.ProcessEnv;
    readonly platform?: NodeJS.Platform;
  } = {},
): OplMigrationReceipt | null {
  const normalized = sanitizeOplAppSlug(slug);
  const preset = FAMILY_LEGACY_ALIASES[normalized];
  const kind = options.kind ?? preset?.kind ?? 'data';
  const legacyRelativePaths = options.legacyRelativePaths ?? preset?.relativePaths ?? [];
  const createSymlink = options.createCompatibilitySymlink ?? preset?.symlink ?? false;
  if (legacyRelativePaths.length === 0) return null;

  const appPaths = resolveOplAppPaths(normalized, options);
  const destination = appDirForKind(appPaths, kind);
  const receiptPath = path.join(destination, OPL_MIGRATION_RECEIPT_FILENAME);
  if (fs.existsSync(receiptPath)) {
    try {
      return JSON.parse(fs.readFileSync(receiptPath, 'utf8')) as OplMigrationReceipt;
    } catch {
      // Fall through if receipt was unreadable.
    }
  }

  const migratedSources: string[] = [];
  let migratedEntries = 0;
  let migratedBytes = 0;
  let symlinkCreated = false;

  for (const rel of legacyRelativePaths) {
    const trimmed = rel.trim().replace(/^\/+/, '');
    if (!trimmed) continue;
    const legacyPath = path.join(appPaths.home_dir, trimmed);
    let st: fs.Stats;
    try {
      st = fs.lstatSync(legacyPath);
    } catch {
      continue;
    }
    if (st.isSymbolicLink() || !st.isDirectory()) continue;
    if (path.resolve(legacyPath) === path.resolve(destination)) continue;

    const stats = measureTree(legacyPath);
    fs.mkdirSync(path.dirname(destination), { recursive: true });
    if (!fs.existsSync(destination)) {
      fs.renameSync(legacyPath, destination);
    } else {
      mergeTree(legacyPath, destination);
      if (fs.existsSync(legacyPath) && fs.readdirSync(legacyPath).length === 0) {
        fs.rmdirSync(legacyPath);
      }
    }

    if (createSymlink && !fs.existsSync(legacyPath)) {
      fs.symlinkSync(destination, legacyPath);
      symlinkCreated = true;
    }
    migratedSources.push(legacyPath);
    migratedEntries += stats.entries;
    migratedBytes += stats.bytes;
  }

  if (migratedSources.length === 0) return null;

  const receipt: OplMigrationReceipt = {
    schema_version: 1,
    slug: normalized,
    kind,
    source_paths: migratedSources,
    destination_path: destination,
    migrated_entries: migratedEntries,
    migrated_bytes: migratedBytes,
    compatibility_symlink_created: symlinkCreated,
    adopted_at: new Date().toISOString(),
  };
  const tmpReceipt = `${receiptPath}.tmp.${process.pid}`;
  fs.writeFileSync(tmpReceipt, `${JSON.stringify(receipt, null, 2)}\n`, 'utf8');
  fs.renameSync(tmpReceipt, receiptPath);
  return receipt;
}

export function pruneOplAppLogs(
  slug: string,
  options: {
    readonly maxAgeDays?: number;
    readonly maxTotalBytes?: number;
    readonly nowMs?: number;
    readonly homeDir?: string;
    readonly env?: NodeJS.ProcessEnv;
    readonly platform?: NodeJS.Platform;
  } = {},
): number {
  const appPaths = resolveOplAppPaths(slug, options);
  if (!fs.existsSync(appPaths.logs_dir)) return 0;
  const maxAgeDays = Math.max(1, options.maxAgeDays ?? DEFAULT_OPL_LOG_RETENTION_DAYS);
  const maxTotalBytes = options.maxTotalBytes ?? DEFAULT_OPL_MAX_LOG_BYTES;
  const cutoffMs = (options.nowMs ?? Date.now()) - maxAgeDays * 86_400_000;

  const files: Array<{ full: string; mtimeMs: number; size: number }> = [];
  const collect = (dir: string) => {
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      if (ent.name.startsWith('.')) continue;
      const full = path.join(dir, ent.name);
      const st = fs.lstatSync(full);
      if (st.isDirectory() && !st.isSymbolicLink()) collect(full);
      else if (st.isFile()) files.push({ full, mtimeMs: st.mtimeMs, size: st.size });
    }
  };
  collect(appPaths.logs_dir);

  let removed = 0;
  const retained: typeof files = [];
  for (const item of files) {
    if (item.mtimeMs < cutoffMs) {
      try {
        fs.unlinkSync(item.full);
        removed += 1;
        continue;
      } catch {
        // Keep in retained list if unlink failed.
      }
    }
    retained.push(item);
  }

  let totalBytes = retained.reduce((acc, item) => acc + item.size, 0);
  if (totalBytes > maxTotalBytes) {
    retained.sort((a, b) => a.mtimeMs - b.mtimeMs);
    for (const item of retained) {
      if (totalBytes <= maxTotalBytes) break;
      try {
        fs.unlinkSync(item.full);
        totalBytes -= item.size;
        removed += 1;
      } catch {
        // Ignore unlink errors.
      }
    }
  }
  return removed;
}

function canonicalizeForContainment(target: string): string {
  const absolute = path.resolve(target);
  const missing: string[] = [];
  let existing = absolute;
  while (!fs.existsSync(existing)) {
    const parent = path.dirname(existing);
    if (parent === existing) return absolute;
    missing.unshift(path.basename(existing));
    existing = parent;
  }
  let canonicalExisting = existing;
  try {
    canonicalExisting = fs.realpathSync(existing);
  } catch {
    // Fall back to lexical path if realpath is unavailable.
  }
  return path.join(canonicalExisting, ...missing);
}

function isWithin(parent: string, child: string): boolean {
  const rel = path.relative(
    canonicalizeForContainment(parent),
    canonicalizeForContainment(child),
  );
  return rel === ''
    || (rel !== '..'
      && !rel.startsWith(`..${path.sep}`)
      && !path.isAbsolute(rel));
}

function isHermeticRepoTempState(stateDir: string): boolean {
  const tempRoot = process.env.OPL_REPO_TEMP_ROOT?.trim();
  return process.env.OPL_REPO_TEMP_ENV_ACTIVE?.trim() === '1'
    && Boolean(tempRoot)
    && isWithin(tempRoot as string, stateDir);
}

function defaultUserStateDir(homeDir: string): string {
  if (process.platform === 'darwin') {
    return path.join(homeDir, 'Library', 'Application Support', 'OPL', 'state');
  }
  if (process.platform === 'win32') {
    const appData = process.env.LOCALAPPDATA?.trim() || path.join(homeDir, 'AppData', 'Local');
    return path.join(appData, 'OPL', 'state');
  }
  const xdgState = process.env.XDG_STATE_HOME?.trim() || path.join(homeDir, '.local', 'state');
  return path.join(xdgState, 'opl');
}

export function resolveStatePaths(options: {
  stateDir?: string;
  dataDir?: string;
} = {}): StatePaths {
  const explicitArgStateDir = options.stateDir?.trim() || null;
  const envStateDir = process.env.OPL_STATE_DIR?.trim() || null;
  const explicitStateDir = explicitArgStateDir ?? envStateDir;

  const homeDir = process.env.HOME?.trim() || os.homedir();
  const dataDir = options.dataDir?.trim() || process.env.OPL_DATA_DIR?.trim() || null;

  const stateDir = explicitStateDir
    ? path.resolve(explicitStateDir)
    : dataDir
      ? path.join(path.resolve(dataDir), 'opl', 'state')
      : defaultUserStateDir(homeDir);

  const testContextKey = TEST_CONTEXT_ENV_KEYS.find((key) => Boolean(process.env[key]?.trim()));
  if (!explicitStateDir && testContextKey && !isHermeticRepoTempState(stateDir)) {
    throw new KernelError(
      'STATE_DIR_FORBIDDEN',
      `OPL_STATE_DIR or explicit stateDir is required when ${testContextKey} is active.`,
      { test_context_key: testContextKey, resolved_state_dir: stateDir },
    );
  }

  const runDir = path.join(stateDir, 'run');
  const socketHash = crypto.createHash('sha256').update(stateDir).digest('hex').slice(0, 12);
  const socketPath = process.platform === 'win32'
    ? `\\\\.\\pipe\\opld-${socketHash}`
    : path.join(runDir, 'opld.sock');

  return {
    home_dir: homeDir,
    state_dir: stateDir,
    db_file: path.join(stateDir, 'opl.db'),
    run_dir: runDir,
    lock_file: path.join(runDir, 'opld.lock'),
    session_file: path.join(runDir, 'opld.session.json'),
    socket_path: socketPath,
  };
}

export function ensureStateDir(paths: StatePaths = resolveStatePaths()): StatePaths {
  fs.mkdirSync(paths.state_dir, { recursive: true });
  fs.mkdirSync(paths.run_dir, { recursive: true });
  return paths;
}

/** Locate a legacy default-state entry for read-only migration. */
export function legacyDefaultStateEntry(paths: Pick<StatePaths, 'home_dir' | 'state_dir'>, name: string): string | null {
  if (process.platform === 'darwin' || path.resolve(paths.state_dir) !== path.resolve(defaultUserStateDir(paths.home_dir))) return null;
  return path.join(paths.home_dir, 'Library', 'Application Support', 'OPL', 'state', name);
}

/** Check whether a candidate file exists and has executable permissions on POSIX. */
export function isExecutableFile(filePath: string): boolean {
  try {
    if (!fs.existsSync(filePath)) return false;
    const stat = fs.statSync(filePath);
    if (!stat.isFile()) return false;
    if (process.platform !== 'win32') {
      fs.accessSync(filePath, fs.constants.X_OK);
    }
    return true;
  } catch {
    return false;
  }
}

/**
 * Shared macOS/POSIX GUI fallback PATH directories when launched outside an interactive shell
 * (e.g. LaunchAgent, Finder, or Xcode/Electron app bundle).
 */
export function posixGuiFallbackPathDirs(
  env: NodeJS.ProcessEnv = process.env,
  options: {
    readonly extraDirs?: readonly string[];
    readonly requireOptInForCustomEnv?: boolean;
  } = {},
): string[] {
  if (process.platform === 'win32') return [];
  if (options.requireOptInForCustomEnv && env !== process.env && env.OPL_ENABLE_GUI_PATH_FALLBACK !== '1') {
    return [];
  }
  const home = env.HOME?.trim() || env.USERPROFILE?.trim() || process.env.HOME?.trim() || os.homedir();
  const baseDirs = [
    home ? path.join(home, '.local', 'bin') : '',
    home ? path.join(home, '.bun', 'bin') : '',
    '/opt/homebrew/bin',
    '/usr/local/bin',
    ...(options.extraDirs ?? []),
  ];
  return [...new Set(baseDirs.map((dir) => dir.trim()).filter(Boolean))];
}

/** Merge current PATH entries with POSIX GUI fallback directories without duplicates. */
export function mergePosixGuiFallbackPath(
  env: NodeJS.ProcessEnv = process.env,
  extraDirs: readonly string[] = [],
): string {
  const existing = (env.PATH ?? '')
    .split(path.delimiter)
    .map((entry) => entry.trim())
    .filter(Boolean);
  const fallback = posixGuiFallbackPathDirs(env, { extraDirs });
  return [...new Set([...existing, ...fallback])].join(path.delimiter);
}
