import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { isRecord } from '@opl/core';
import {
  agyRuntimeRoot,
  codexRuntimeRoot,
  codexStartupReady,
  managedAgyBinary,
  managedCodexBinary,
  observedAgyVersionCached,
  observedCodexVersion,
  readActiveEngineSlotReceipt,
  readEnginePreferences,
  resolveAgyBinary,
  resolveCodexBinary,
} from '@opl/runway';
import type { PackService } from '@opl/pack';
import type { ConnectService } from '@opl/connect';
import type { WorkspaceService } from '@opl/workspace';

type DependencySourceSpec = {
  readonly dependencyId: string;
  readonly binary: string;
  readonly kind: string;
  readonly managedByContract: boolean;
};

let cachedDependencySpecs: readonly DependencySourceSpec[] | null = null;

function loadRuntimeDependencySpecs(): readonly DependencySourceSpec[] {
  if (cachedDependencySpecs) return cachedDependencySpecs;
  const specs: DependencySourceSpec[] = [];
  const seen = new Set<string>();
  try {
    const contractPath = path.resolve(import.meta.dirname, '../../../../contracts/opl-framework/dependency-release-sources.json');
    const parsed: unknown = JSON.parse(fs.readFileSync(contractPath, 'utf8'));
    const sources = isRecord(parsed) && isRecord(parsed.sources) ? parsed.sources : {};
    for (const [dependencyId, raw] of Object.entries(sources)) {
      if (!isRecord(raw)) continue;
      const meta = isRecord(raw.install_metadata) ? raw.install_metadata : {};
      const binary = typeof meta.binary === 'string' && meta.binary.trim() ? meta.binary.trim() : dependencyId;
      const kind = typeof raw.kind === 'string' ? raw.kind : 'binary';
      specs.push({ dependencyId, binary, kind, managedByContract: true });
      seen.add(dependencyId);
    }
  } catch {
    /* Fallback to known baseline if contract file is relocated. */
  }
  const hostTools: ReadonlyArray<readonly [string, string]> = [
    ['ffmpeg', 'ffmpeg'],
    ['gh', 'gh'],
    ['git', 'git'],
    ['docker', 'docker'],
  ];
  for (const [dependencyId, binary] of hostTools) {
    if (seen.has(dependencyId)) continue;
    specs.push({ dependencyId, binary, kind: 'host-cli', managedByContract: false });
  }
  cachedDependencySpecs = specs;
  return specs;
}

export interface ProjectedRuntimeDependency {
  readonly dependency_id: string;
  readonly dependency_kind: string;
  readonly installed: boolean;
  readonly version: string | null;
  readonly latest_version: string | null;
  readonly currentness: 'current' | 'unknown' | 'missing';
  readonly status: 'ready' | 'missing';
  readonly ownership: 'opl_managed' | 'external_detected' | 'uninstalled';
  readonly update_policy: string;
  readonly update_mode: 'silent_managed' | 'explicit_owner_delegated' | 'detect_only_guidance';
  readonly activation_policy: string;
  readonly binary_path?: string;
}

let runtimeDepsProjectionCache: {
  key: string;
  readAt: number;
  items: readonly ProjectedRuntimeDependency[];
} | null = null;

function isExecutableFile(candidate: string): boolean {
  try {
    const stat = fs.statSync(candidate);
    if (!stat.isFile()) return false;
    if (process.platform === 'win32') return true;
    return (stat.mode & 0o111) !== 0;
  } catch {
    return false;
  }
}

function readReceiptVersionNearBinary(binaryPath: string, dependencyId: string): string | null {
  if (dependencyId === 'node' && path.resolve(binaryPath) === path.resolve(process.execPath)) {
    return process.versions.node;
  }
  const dirMatch = /(?:node-|v)(\d+\.\d+\.\d+)/.exec(binaryPath);
  if (dirMatch?.[1]) return dirMatch[1];
  const candidates = [
    path.join(path.dirname(binaryPath), 'receipt.json'),
    path.join(path.dirname(path.dirname(binaryPath)), 'receipt.json'),
  ];
  for (const receiptPath of candidates) {
    try {
      if (!fs.lstatSync(receiptPath, { throwIfNoEntry: false })?.isFile()) continue;
      const receipt: unknown = JSON.parse(fs.readFileSync(receiptPath, 'utf8'));
      if (isRecord(receipt) && typeof receipt.version === 'string' && receipt.version.trim()) {
        return receipt.version.trim();
      }
    } catch {
      /* Ignore unreadable receipt. */
    }
  }
  return null;
}

export function projectRuntimeDependencies(input: {
  readonly stateDir?: string;
  readonly codex: ReturnType<typeof projectCodexRuntime>;
  readonly agy: ReturnType<typeof projectAgyRuntime>;
}): readonly ProjectedRuntimeDependency[] {
  const cacheKey = [
    input.stateDir ?? '',
    input.codex.installed_version ?? '',
    input.codex.runtime_binary_path ?? '',
    input.agy.installed_version ?? '',
    input.agy.runtime_binary_path ?? '',
  ].join('\0');
  const now = Date.now();
  if (runtimeDepsProjectionCache && runtimeDepsProjectionCache.key === cacheKey && now - runtimeDepsProjectionCache.readAt < 60_000) {
    return runtimeDepsProjectionCache.items;
  }

  const home = os.homedir();
  const fullRuntimeHome = process.env.OPL_FULL_RUNTIME_HOME?.trim() || '';
  const managedDirs: string[] = [];
  if (fullRuntimeHome) {
    managedDirs.push(path.join(fullRuntimeHome, 'bin'), path.join(fullRuntimeHome, 'tools', 'bin'));
  }
  if (input.stateDir) {
    managedDirs.push(path.join(input.stateDir, 'runtime', 'bin'), path.join(input.stateDir, 'tools', 'bin'));
  }
  const toolchainRoot = process.env.OPL_MANAGED_TOOLCHAIN_ROOT?.trim() || path.join(home, '.opl', 'toolchain');
  try {
    if (fs.existsSync(toolchainRoot)) {
      for (const entry of fs.readdirSync(toolchainRoot, { withFileTypes: true })) {
        if (entry.isDirectory()) managedDirs.push(path.join(toolchainRoot, entry.name, 'bin'));
      }
    }
  } catch {
    /* Optional managed toolchain scan. */
  }
  managedDirs.push(
    path.join(home, '.opl', 'runtime-deps', 'bin'),
    path.join(home, '.opl', 'bin'),
  );

  const pathDirs = (process.env.PATH ?? '')
    .split(path.delimiter)
    .map((segment) => segment.trim())
    .filter(Boolean);
  const externalDirs = Array.from(new Set([
    ...pathDirs,
    path.join(home, '.local', 'bin'),
    path.join(home, '.bun', 'bin'),
    path.join(home, '.cargo', 'bin'),
    '/opt/homebrew/bin',
    '/usr/local/bin',
    '/usr/bin',
  ]));

  const specs = loadRuntimeDependencySpecs();
  const items: ProjectedRuntimeDependency[] = specs.map((spec) => {
    if (spec.dependencyId === 'codex-cli') {
      const installed = input.codex.executable_status === 'executable';
      const isManaged = input.codex.source === 'runtime';
      return {
        dependency_id: 'codex-cli',
        dependency_kind: 'ai_engine',
        installed,
        version: input.codex.installed_version,
        latest_version: null,
        currentness: installed ? 'current' : 'missing',
        status: installed ? 'ready' : 'missing',
        ownership: !installed ? 'uninstalled' : (isManaged ? 'opl_managed' : 'external_detected'),
        update_policy: 'updated_with_opl_base_framework_generation',
        update_mode: isManaged || !installed ? 'silent_managed' : 'explicit_owner_delegated',
        activation_policy: 'always_active',
        ...(input.codex.runtime_binary_path ? { binary_path: input.codex.runtime_binary_path } : {}),
      };
    }
    if (spec.dependencyId === 'agy-cli') {
      const installed = input.agy.executable_status === 'executable';
      const isManaged = input.agy.source === 'runtime';
      return {
        dependency_id: 'agy-cli',
        dependency_kind: 'ai_engine',
        installed,
        version: input.agy.installed_version,
        latest_version: null,
        currentness: installed ? 'current' : 'missing',
        status: installed ? 'ready' : 'missing',
        ownership: !installed ? 'uninstalled' : (isManaged ? 'opl_managed' : 'external_detected'),
        update_policy: 'updated_with_opl_base_framework_generation',
        update_mode: isManaged || !installed ? 'silent_managed' : 'explicit_owner_delegated',
        activation_policy: 'on_demand',
        ...(input.agy.runtime_binary_path ? { binary_path: input.agy.runtime_binary_path } : {}),
      };
    }

    let resolvedPath: string | undefined;
    let managedHit = false;
    for (const dir of managedDirs) {
      const candidate = path.join(dir, spec.binary);
      if (isExecutableFile(candidate)) {
        resolvedPath = candidate;
        managedHit = true;
        break;
      }
    }
    if (!resolvedPath) {
      for (const dir of externalDirs) {
        const candidate = path.join(dir, spec.binary);
        if (isExecutableFile(candidate)) {
          resolvedPath = candidate;
          managedHit = false;
          break;
        }
      }
    }

    const installed = Boolean(resolvedPath);
    const version = resolvedPath ? readReceiptVersionNearBinary(resolvedPath, spec.dependencyId) : null;
    const ownership = !installed ? 'uninstalled' : (managedHit ? 'opl_managed' : 'external_detected');
    const updateMode = !spec.managedByContract
      ? 'detect_only_guidance'
      : managedHit || !installed
        ? 'silent_managed'
        : 'detect_only_guidance';
    return {
      dependency_id: spec.dependencyId,
      dependency_kind: spec.managedByContract ? 'runtime_tool' : 'host_cli',
      installed,
      version,
      latest_version: null,
      currentness: installed ? 'current' : 'missing',
      status: installed ? 'ready' : 'missing',
      ownership,
      update_policy: spec.managedByContract ? 'updated_with_opl_base_framework_generation' : 'detect_only_guidance',
      update_mode: updateMode,
      activation_policy: 'on_demand',
      ...(resolvedPath ? { binary_path: resolvedPath } : {}),
    };
  });

  runtimeDepsProjectionCache = { key: cacheKey, readAt: now, items };
  return items;
}

export function projectCodexRuntime(stateDir?: string) {
  const effectiveEnv = stateDir ? { ...process.env, OPL_STATE_DIR: stateDir } : process.env;
  const prefs = readEnginePreferences(effectiveEnv, stateDir);
  const runtimeRoot = codexRuntimeRoot(effectiveEnv);
  const managed = managedCodexBinary(effectiveEnv);
  let selected: ReturnType<typeof resolveCodexBinary> = null;
  try {
    selected = resolveCodexBinary(undefined, effectiveEnv, { stateDir });
  } catch {
    /* Invalid configured executable. */
  }
  const ready = selected !== null && codexStartupReady(effectiveEnv);
  const slotReceipt = readActiveEngineSlotReceipt(runtimeRoot, 'codex');
  const managedVersion = observedCodexVersion(managed) ?? slotReceipt?.version ?? null;
  const selectedVersion = selected ? (observedCodexVersion(selected.path) ?? (selected.source === 'runtime' ? slotReceipt?.version ?? null : null)) : null;
  return {
    installed_version: managedVersion ?? selectedVersion,
    managed_version: managedVersion,
    selected_version: selectedVersion,
    parsed_version: selectedVersion,
    startup_ready: ready,
    executable_status: selected ? 'executable' : 'unavailable',
    runtime_root: runtimeRoot,
    runtime_binary_path: selected?.path ?? null,
    managed_binary_path: managed,
    source: selected?.source ?? null,
    engine_source_preference: prefs.engine_source,
    auto_update_engines: prefs.auto_update_engines,
  };
}

export function projectAgyRuntime(stateDir?: string) {
  const effectiveEnv = stateDir ? { ...process.env, OPL_STATE_DIR: stateDir } : process.env;
  const prefs = readEnginePreferences(effectiveEnv, stateDir);
  const runtimeRoot = agyRuntimeRoot(effectiveEnv);
  const managed = managedAgyBinary(effectiveEnv);
  let selected: ReturnType<typeof resolveAgyBinary> = null;
  try {
    selected = resolveAgyBinary(undefined, effectiveEnv, { stateDir });
  } catch {
    /* Invalid configured executable. */
  }
  const slotReceipt = readActiveEngineSlotReceipt(runtimeRoot, 'agy');
  const managedVersion = observedAgyVersionCached(managed) ?? slotReceipt?.version ?? null;
  const selectedVersion = selected ? (observedAgyVersionCached(selected.path) ?? (selected.source === 'runtime' ? slotReceipt?.version ?? null : null)) : null;
  return {
    installed_version: managedVersion ?? selectedVersion,
    managed_version: managedVersion,
    selected_version: selectedVersion,
    parsed_version: selectedVersion,
    startup_ready: selected !== null,
    executable_status: selected ? 'executable' as const : 'unavailable' as const,
    runtime_binary_path: selected?.path ?? null,
    managed_binary_path: managed,
    source: selected?.source ?? null,
    engine_source_preference: prefs.engine_source,
    auto_update_engines: prefs.auto_update_engines,
  };
}

function inventory(root: string) {
  let files = 0;
  let size = 0;
  let complete = true;
  const pending = [root];
  let visited = 0;
  while (pending.length) {
    const target = pending.pop()!;
    try {
      const stat = fs.lstatSync(target);
      if (stat.isFile()) {
        files += 1;
        size += stat.size;
      } else if (stat.isDirectory()) {
        const dir = fs.opendirSync(target);
        try {
          for (let entry = dir.readSync(); entry; entry = dir.readSync()) {
            if (++visited > 16_384) {
              complete = false;
              pending.length = 0;
              break;
            }
            if (entry.isDirectory() || entry.isFile()) pending.push(path.join(target, entry.name));
          }
        } finally {
          dir.closeSync();
        }
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') complete = false;
    }
  }
  return { path: root, size_bytes: size, file_count: files, complete };
}

async function inventoryAsync(root: string, signal?: AbortSignal) {
  let files = 0;
  let size = 0;
  let complete = true;
  const pending = [root];
  let visited = 0;
  while (pending.length) {
    if (signal?.aborted) {
      complete = false;
      break;
    }
    const target = pending.pop()!;
    try {
      const stat = await fs.promises.lstat(target);
      if (signal?.aborted) {
        complete = false;
        break;
      }
      if (stat.isFile()) {
        files += 1;
        size += stat.size;
      } else if (stat.isDirectory()) {
        const dir = await fs.promises.opendir(target);
        try {
          for await (const entry of dir) {
            if (signal?.aborted) {
              complete = false;
              pending.length = 0;
              break;
            }
            if (++visited > 16_384) {
              complete = false;
              pending.length = 0;
              break;
            }
            if (entry.isDirectory() || entry.isFile()) pending.push(path.join(target, entry.name));
          }
        } catch {
          complete = false;
        }
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') complete = false;
    }
  }
  return { path: root, size_bytes: size, file_count: files, complete };
}

export function readStorageLifecycle(pack: PackService) {
  return {
    surface_kind: 'opl_storage_lifecycle_projection.v1',
    read_only: true,
    package_cache: inventory(pack.cacheRoot),
    package_store: inventory(pack.packagesRoot),
  };
}

export async function readStorageLifecycleAsync(pack: PackService, signal?: AbortSignal) {
  const [package_cache, package_store] = await Promise.all([
    inventoryAsync(pack.cacheRoot, signal),
    inventoryAsync(pack.packagesRoot, signal),
  ]);
  return {
    surface_kind: 'opl_storage_lifecycle_projection.v1',
    read_only: true,
    package_cache,
    package_store,
  };
}

export function projectApplicationManagement(
  sources: ReturnType<WorkspaceService['listSources']>,
  connections: ReturnType<ConnectService['list']>,
  model: { model_access_ready: boolean; provider_name: string | null },
) {
  return {
    surface_kind: 'opl_application_management_projection.v1',
    shared_resources: [
      ...sources.map(source => ({
        resource_id: source.source_id, resource_kind: 'knowledge_source', label: source.source_id,
        status: source.status === 'active' ? 'ready' : 'attention',
        source_refs: ['knowledge_source:' + source.source_id], source_id: source.source_id,
        consumer_package_ids: [], owner_settings_route: 'settings.resources', relation_kind: 'configured',
        action_ids: ['knowledge_source_check', 'knowledge_source_configure', 'knowledge_source_disconnect'],
      })),
      ...connections.map(connection => ({
        resource_id: connection.connection_id, resource_kind: 'connection', label: connection.display_name,
        status: connection.status === 'active' ? 'ready' : 'attention',
        source_refs: ['connection:' + connection.connection_id], connection_id: connection.connection_id,
        consumer_package_ids: [], owner_settings_route: 'settings.connections', relation_kind: 'configured',
        action_ids: ['connection_test', 'connection_update', 'connection_delete'],
      })),
      {
        resource_id: 'codex-model-access', resource_kind: 'model', label: model.provider_name ?? 'Codex model access',
        status: model.model_access_ready ? 'ready' : 'attention', source_refs: ['app_state.core.codex'],
        consumer_package_ids: [], owner_settings_route: 'settings.model_access', relation_kind: 'configured',
      },
    ],
  };
}
