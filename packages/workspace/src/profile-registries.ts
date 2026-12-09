import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  canonicalJsonText,
  isRecord,
  newId,
  nowIso,
  resolveStatePaths,
  txImmediate,
  type SqliteDb,
} from '@opl/core';
import { sha256Prefixed } from './path-safety.ts';
import type { KnowledgeSourceScope } from './types.ts';

export interface SyncExternalRegistriesOptions {
  readonly stateDir?: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly discoverUserProfiles?: boolean;
}

export interface SyncExternalRegistriesResult {
  readonly synced_sources: number;
  readonly synced_bindings: number;
  readonly registered_profiles: number;
}

interface DiscoveredRegistryTarget {
  readonly registryPath: string;
  readonly boundWorkspaceRoot?: string;
  readonly allowedSourceIds?: ReadonlySet<string>;
}

const registryStampCache = new Map<string, string>();

function fileStamp(filePath: string): string | null {
  const st = fs.statSync(filePath, { bigint: true, throwIfNoEntry: false });
  if (!st || !st.isFile()) return null;
  return `${filePath}:${st.dev}:${st.ino}:${st.size}:${st.mtimeNs}`;
}

function resolveRealDirOrNull(dirPath: string): string | null {
  try {
    const st = fs.statSync(dirPath, { throwIfNoEntry: false });
    if (!st || !st.isDirectory()) return null;
    return fs.realpathSync(dirPath);
  } catch {
    return null;
  }
}

function detectObsidianAdapter(sourceId: string, rootDir: string | null): boolean {
  if (sourceId.toLowerCase().includes('obsidian')) return true;
  if (!rootDir) return false;
  let current = rootDir;
  for (let depth = 0; depth < 4; depth += 1) {
    const marker = path.join(current, '.obsidian');
    if (fs.statSync(marker, { throwIfNoEntry: false })?.isDirectory()) {
      return true;
    }
    const parent = path.dirname(current);
    if (parent === current) break;
    current = parent;
  }
  return false;
}

function inferSourceScope(
  rawSource: Record<string, unknown>,
  items: readonly unknown[],
  sourceId: string,
): KnowledgeSourceScope {
  const explicit = rawSource.scope;
  if (
    explicit === 'personal_profile'
    || explicit === 'long_term_topic'
    || explicit === 'project_local'
  ) {
    return explicit;
  }
  let hasOwner = false;
  let hasTopic = false;
  let hasProject = false;
  for (const rawItem of items) {
    if (!isRecord(rawItem)) continue;
    const bodyRef = isRecord(rawItem.body_ref) ? rawItem.body_ref : null;
    if (!bodyRef || bodyRef.source_id !== sourceId) continue;
    const scope = isRecord(rawItem.scope) ? rawItem.scope : null;
    const kind = scope?.kind;
    if (kind === 'owner') hasOwner = true;
    else if (kind === 'topic') hasTopic = true;
    else if (kind === 'project') hasProject = true;
  }
  if (hasProject && !hasTopic && !hasOwner) return 'project_local';
  if (hasTopic && !hasOwner) return 'long_term_topic';
  return 'personal_profile';
}

function computeRegistrySourceRevision(items: readonly unknown[], sourceId: string): string {
  const activeDigests: Array<{ id: string; sha: string }> = [];
  for (const rawItem of items) {
    if (!isRecord(rawItem) || rawItem.status === 'retired' || rawItem.status === 'revoked') continue;
    const kid = typeof rawItem.knowledge_id === 'string' ? rawItem.knowledge_id.trim() : '';
    const bodyRef = isRecord(rawItem.body_ref) ? rawItem.body_ref : null;
    if (!kid || !bodyRef || bodyRef.source_id !== sourceId) continue;
    const sha = typeof bodyRef.sha256 === 'string' ? bodyRef.sha256.trim() : '';
    if (sha) activeDigests.push({ id: kid, sha });
  }
  if (activeDigests.length === 0) return '1';
  activeDigests.sort((a, b) => a.id.localeCompare(b.id));
  return sha256Prefixed(canonicalJsonText(activeDigests));
}

function shouldAutoDiscoverUserProfiles(options: SyncExternalRegistriesOptions): boolean {
  if (options.discoverUserProfiles !== undefined) return options.discoverUserProfiles;
  const env = options.env ?? process.env;
  if (env.OPL_PROFILE_WORKSPACE?.trim()) return true;
  if (env.NODE_TEST_CONTEXT) return false;
  if (!options.stateDir) return false;
  try {
    const defaultStateDir = env.OPL_STATE_DIR?.trim()
      ? path.resolve(env.OPL_STATE_DIR.trim())
      : resolveStatePaths().state_dir;
    return path.resolve(options.stateDir) === path.resolve(defaultStateDir);
  } catch {
    return false;
  }
}

function discoverProfileDirs(options: SyncExternalRegistriesOptions): string[] {
  const env = options.env ?? process.env;
  const dirs = new Set<string>();
  const explicitProfile = env.OPL_PROFILE_WORKSPACE?.trim();
  if (explicitProfile) {
    const real = resolveRealDirOrNull(path.resolve(explicitProfile));
    if (real) dirs.add(real);
    return [...dirs];
  }
  if (!shouldAutoDiscoverUserProfiles(options)) return [];
  const homeDir = env.HOME?.trim() || os.homedir();
  const profilesRoot = path.join(homeDir, 'OPL', 'profiles');
  const realProfilesRoot = resolveRealDirOrNull(profilesRoot);
  if (!realProfilesRoot) return [];
  try {
    for (const entry of fs.readdirSync(realProfilesRoot, { withFileTypes: true })) {
      if (!entry.isDirectory() || entry.name.startsWith('.')) continue;
      const candidate = resolveRealDirOrNull(path.join(realProfilesRoot, entry.name));
      if (!candidate) continue;
      const hasMarker =
        fs.statSync(path.join(candidate, '.opl-profile-workspace.json'), { throwIfNoEntry: false })?.isFile()
        || fs.statSync(path.join(candidate, 'data', 'knowledge-sources.json'), { throwIfNoEntry: false })?.isFile()
        || fs.statSync(path.join(candidate, 'shared', 'memory', 'knowledge-bindings.json'), { throwIfNoEntry: false })?.isFile();
      if (hasMarker) dirs.add(candidate);
    }
  } catch {
    // Ignore unreadable user profile root.
  }
  return [...dirs];
}

function collectBindingsFromWorkspaceRoot(wsRoot: string, out: DiscoveredRegistryTarget[]): void {
  const bindingsPath = path.join(wsRoot, 'shared', 'memory', 'knowledge-bindings.json');
  if (fs.statSync(bindingsPath, { throwIfNoEntry: false })?.isFile()) {
    try {
      const parsed = JSON.parse(fs.readFileSync(bindingsPath, 'utf8')) as unknown;
      if (isRecord(parsed) && Array.isArray(parsed.registries)) {
        for (const entry of parsed.registries) {
          if (!isRecord(entry) || typeof entry.registry_ref !== 'string' || !entry.registry_ref.trim()) continue;
          const rawRef = entry.registry_ref.trim();
          const resolvedRef = path.isAbsolute(rawRef) ? path.resolve(rawRef) : path.resolve(wsRoot, rawRef);
          if (!fs.statSync(resolvedRef, { throwIfNoEntry: false })?.isFile()) continue;
          const realRegistryPath = fs.realpathSync(resolvedRef);
          const sourceIds = Array.isArray(entry.source_ids)
            ? new Set(entry.source_ids.filter((s): s is string => typeof s === 'string' && s.trim().length > 0))
            : undefined;
          out.push({
            registryPath: realRegistryPath,
            boundWorkspaceRoot: wsRoot,
            ...(sourceIds ? { allowedSourceIds: sourceIds } : {}),
          });
        }
      }
    } catch {
      // Ignore malformed knowledge-bindings.json in workspace.
    }
  }

  const localRegistry = path.join(wsRoot, 'data', 'knowledge-sources.json');
  if (fs.statSync(localRegistry, { throwIfNoEntry: false })?.isFile()) {
    try {
      out.push({
        registryPath: fs.realpathSync(localRegistry),
        boundWorkspaceRoot: wsRoot,
      });
    } catch {
      // Ignore broken symlink.
    }
  }
}

export function syncExternalKnowledgeRegistries(
  db: SqliteDb,
  options: SyncExternalRegistriesOptions = {},
): SyncExternalRegistriesResult {
  const profileDirs = discoverProfileDirs(options);
  let registeredProfiles = 0;

  if (profileDirs.length > 0) {
    txImmediate(db, () => {
      const findWs = db.prepare('SELECT workspace_id FROM workspaces WHERE root_path = ?');
      const insertWs = db.prepare(
        'INSERT INTO workspaces (workspace_id, name, root_path, domain_id, revision, metadata_json, created_at, updated_at) VALUES (?, ?, ?, ?, 1, ?, ?, ?)',
      );
      const ts = nowIso();
      for (const profileDir of profileDirs) {
        const existing = findWs.get(profileDir) as { workspace_id: string } | undefined;
        if (!existing) {
          const base = path.basename(profileDir) || 'profile';
          insertWs.run(
            newId('ws'),
            `Profile · ${base}`,
            profileDir,
            'persona',
            JSON.stringify({ profile_workspace: true }),
            ts,
            ts,
          );
          registeredProfiles += 1;
        }
      }
    });
  }

  const workspaces = db
    .prepare('SELECT workspace_id, root_path, metadata_json FROM workspaces')
    .all() as Array<{ workspace_id: string; root_path: string; metadata_json: string }>;

  const wsByRoot = new Map<string, { workspace_id: string; root_path: string; metadata_json: string }>();
  const targets: DiscoveredRegistryTarget[] = [];

  for (const ws of workspaces) {
    const realWsRoot = resolveRealDirOrNull(ws.root_path);
    const keyRoot = realWsRoot ?? path.resolve(ws.root_path);
    wsByRoot.set(keyRoot, ws);
    if (realWsRoot) {
      collectBindingsFromWorkspaceRoot(realWsRoot, targets);
    }
  }
  for (const profileDir of profileDirs) {
    collectBindingsFromWorkspaceRoot(profileDir, targets);
  }

  if (targets.length === 0) {
    return { synced_sources: 0, synced_bindings: 0, registered_profiles: registeredProfiles };
  }

  const cacheKey = options.stateDir ? path.resolve(options.stateDir) : ':memory:';
  const wsIdsStamp = workspaces
    .map((w) => w.workspace_id)
    .sort()
    .join(',');
  const combinedStamp = [
    `ws:${wsIdsStamp}`,
    ...targets
      .map((t) => `${t.registryPath}|${t.boundWorkspaceRoot ?? ''}|${fileStamp(t.registryPath) ?? 'missing'}`)
      .sort(),
  ].join('\n');
  const existingCountRow = db
    .prepare('SELECT COUNT(*) AS cnt FROM knowledge_sources')
    .get() as { cnt: number } | undefined;
  if (
    (existingCountRow?.cnt ?? 0) > 0
    && registryStampCache.get(cacheKey) === combinedStamp
    && registeredProfiles === 0
  ) {
    return { synced_sources: 0, synced_bindings: 0, registered_profiles: 0 };
  }

  const parsedRegistries = new Map<string, Record<string, unknown>>();
  for (const target of targets) {
    if (parsedRegistries.has(target.registryPath)) continue;
    try {
      const parsed = JSON.parse(fs.readFileSync(target.registryPath, 'utf8')) as unknown;
      if (
        isRecord(parsed)
        && parsed.surface_kind === 'opl_knowledge_source_registry'
        && Array.isArray(parsed.sources)
      ) {
        parsedRegistries.set(target.registryPath, parsed);
      }
    } catch {
      // Skip unreadable or non-v2 registry JSON.
    }
  }

  if (parsedRegistries.size === 0) {
    registryStampCache.set(cacheKey, combinedStamp);
    return { synced_sources: 0, synced_bindings: 0, registered_profiles: registeredProfiles };
  }

  let syncedSources = 0;
  let syncedBindings = 0;

  txImmediate(db, () => {
    const readSourceStmt = db.prepare(
      'SELECT source_id, root_path, accepted_revision, status FROM knowledge_sources WHERE source_id = ?',
    );
    const insertSourceStmt = db.prepare(
      'INSERT INTO knowledge_sources (source_id, scope, adapter_kind, root_path, accepted_revision, status, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
    );
    const updateSourceStmt = db.prepare(
      'UPDATE knowledge_sources SET scope = ?, adapter_kind = ?, root_path = ?, accepted_revision = ?, status = ?, updated_at = ? WHERE source_id = ?',
    );
    const linkWsStmt = db.prepare(
      'INSERT OR IGNORE INTO workspace_knowledge_sources (workspace_id, source_id, bound_at) VALUES (?, ?, ?)',
    );
    const ts = nowIso();

    const processedSources = new Set<string>();
    for (const target of targets) {
      const registry = parsedRegistries.get(target.registryPath);
      if (!registry) continue;
      const rawSources = Array.isArray(registry.sources) ? registry.sources : [];
      const rawItems = Array.isArray(registry.items) ? registry.items : [];

      for (const rawSource of rawSources) {
        if (!isRecord(rawSource)) continue;
        const sourceId = typeof rawSource.source_id === 'string' ? rawSource.source_id.trim() : '';
        const rawRoot = typeof rawSource.root === 'string' ? rawSource.root.trim() : '';
        if (!sourceId || !rawRoot || !path.isAbsolute(rawRoot)) continue;
        if (target.allowedSourceIds && !target.allowedSourceIds.has(sourceId)) continue;

        const realSourceRoot = resolveRealDirOrNull(rawRoot);
        const canonicalRoot = realSourceRoot ?? path.resolve(rawRoot);
        const registryRevoked = rawSource.status === 'revoked' || rawSource.status === 'retired';
        const effectiveStatus = registryRevoked
          ? 'revoked'
          : realSourceRoot
            ? 'active'
            : 'unavailable';
        const scope = inferSourceScope(rawSource, rawItems, sourceId);
        const adapterKind =
          typeof rawSource.adapter_kind === 'string' && rawSource.adapter_kind.trim()
            ? rawSource.adapter_kind.trim()
            : detectObsidianAdapter(sourceId, realSourceRoot)
              ? 'obsidian_vault'
              : 'profile_registry';
        const computedRevision = computeRegistrySourceRevision(rawItems, sourceId);

        if (!processedSources.has(sourceId)) {
          processedSources.add(sourceId);
          const existing = readSourceStmt.get(sourceId) as
            | { source_id: string; root_path: string; accepted_revision: string | null; status: string }
            | undefined;

          if (!existing) {
            insertSourceStmt.run(
              sourceId,
              scope,
              adapterKind,
              canonicalRoot,
              computedRevision,
              effectiveStatus,
              ts,
            );
            syncedSources += 1;
          } else if (existing.status !== 'revoked') {
            const nextRev =
              computedRevision !== '1'
                ? computedRevision
                : (existing.accepted_revision ?? '1');
            if (
              existing.root_path !== canonicalRoot
              || existing.status !== effectiveStatus
              || existing.accepted_revision !== nextRev
            ) {
              updateSourceStmt.run(
                scope,
                adapterKind,
                canonicalRoot,
                nextRev,
                effectiveStatus,
                ts,
                sourceId,
              );
              syncedSources += 1;
            }
          }
        }

        const candidateWsRoots = new Set<string>();
        if (target.boundWorkspaceRoot) {
          candidateWsRoots.add(target.boundWorkspaceRoot);
        }
        if (Array.isArray(rawSource.grants)) {
          for (const grant of rawSource.grants) {
            if (!isRecord(grant) || typeof grant.workspace_root !== 'string' || !grant.workspace_root.trim()) {
              continue;
            }
            const realGrantWs = resolveRealDirOrNull(grant.workspace_root.trim());
            candidateWsRoots.add(realGrantWs ?? path.resolve(grant.workspace_root.trim()));
          }
        }

        for (const wsRoot of candidateWsRoots) {
          const matchedWs = wsByRoot.get(wsRoot);
          if (!matchedWs) continue;
          const res = linkWsStmt.run(matchedWs.workspace_id, sourceId, ts);
          if (Number(res.changes) > 0) {
            syncedBindings += 1;
          }
        }
      }
    }
  });

  registryStampCache.set(cacheKey, combinedStamp);
  return {
    synced_sources: syncedSources,
    synced_bindings: syncedBindings,
    registered_profiles: registeredProfiles,
  };
}
