import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { resolveStatePaths } from '@opl/core';
import { PackError } from '../../errors.ts';
import type { OplPackageManifestV2 } from '../../manifest/schema.ts';
import {
  isWithinDirectory,
  normalizeRelativePosixPath,
  resolveSafePackagePath,
} from '../../manifest/validate.ts';
import {
  OPL_LOCAL_MARKETPLACE_NAME,
  assertSafeCodexPluginName,
  buildCodexMcpJson,
  buildCodexPluginJson,
  type MarketplacePluginEntry,
} from '../codex-sync/project.ts';

export interface AgyCarrierPaths {
  readonly agy_root: string;
  readonly marketplace_json: string;
  readonly plugins_dir: string;
  readonly agy_home: string;
  readonly settings_json: string;
  readonly gemini_instructions_md: string;
  readonly agents_instructions_md: string;
}

export function resolveAgyCarrierRoot(options: {
  readonly agyRoot?: string;
  readonly stateDir?: string;
  readonly env?: NodeJS.ProcessEnv;
} = {}): string {
  const env = options.env ?? process.env;
  const explicitRoot = options.agyRoot?.trim() || env.OPL_AGY_MARKETPLACE_DIR?.trim();
  if (explicitRoot) {
    return path.resolve(explicitRoot);
  }
  const explicitStateDir = options.stateDir?.trim() || env.OPL_STATE_DIR?.trim();
  if (explicitStateDir) {
    return path.join(path.resolve(explicitStateDir), 'carriers', 'agy-plugins');
  }
  resolveStatePaths();
  const homeDir = env.HOME?.trim() || os.homedir();
  return path.join(homeDir, '.opl', 'carriers', 'agy-plugins');
}

export function resolveAgyManagedHome(options: {
  readonly agyHome?: string;
  readonly stateDir?: string;
  readonly env?: NodeJS.ProcessEnv;
} = {}): string {
  const env = options.env ?? process.env;
  const explicitHome = options.agyHome?.trim() || env.OPL_AGY_HOME?.trim();
  if (explicitHome) {
    return path.resolve(explicitHome);
  }
  const explicitStateDir = options.stateDir?.trim() || env.OPL_STATE_DIR?.trim();
  if (explicitStateDir) {
    return path.join(path.resolve(explicitStateDir), 'carriers', 'agy-home');
  }
  resolveStatePaths();
  const homeDir = env.HOME?.trim() || os.homedir();
  return path.join(homeDir, '.opl', 'carriers', 'agy-home');
}

export function getAgyCarrierPaths(options: {
  readonly agyRoot?: string;
  readonly agyHome?: string;
  readonly stateDir?: string;
  readonly env?: NodeJS.ProcessEnv;
} = {}): AgyCarrierPaths {
  const agyRoot = resolveAgyCarrierRoot(options);
  const agyHome = resolveAgyManagedHome(options);
  return {
    agy_root: agyRoot,
    marketplace_json: path.join(agyRoot, 'marketplace.json'),
    plugins_dir: path.join(agyRoot, 'plugins'),
    agy_home: agyHome,
    settings_json: path.join(agyHome, 'settings.json'),
    gemini_instructions_md: path.join(agyHome, 'GEMINI.md'),
    agents_instructions_md: path.join(agyHome, 'AGENTS.md'),
  };
}

export function shouldSyncToAgy(manifest: OplPackageManifestV2): boolean {
  const agyHint = manifest.host_hints?.agy;
  if (agyHint?.sync_enabled === false) return false;
  if (agyHint?.sync_enabled === true) return true;
  const codexHint = manifest.host_hints?.codex;
  if (codexHint?.sync_enabled === false) return false;
  if (codexHint?.sync_enabled === true) return true;
  const hasSkills = (manifest.provides?.skills?.length ?? 0) > 0;
  const hasMcp = (manifest.provides?.mcp_servers?.length ?? 0) > 0;
  return hasSkills || hasMcp;
}

export function resolveAgyPluginName(manifest: OplPackageManifestV2): string {
  return assertSafeCodexPluginName(
    manifest.host_hints?.agy?.plugin_name?.trim()
      || manifest.host_hints?.codex?.plugin_name?.trim()
      || manifest.identity.id,
  );
}

function resolveSafePluginTargetDir(pluginsDir: string, pluginName: string): string {
  const safeName = assertSafeCodexPluginName(pluginName);
  const resolvedPluginsDir = path.resolve(pluginsDir);
  const resolvedPluginDir = path.resolve(resolvedPluginsDir, safeName);
  if (!isWithinDirectory(resolvedPluginsDir, resolvedPluginDir) || resolvedPluginDir === resolvedPluginsDir) {
    throw new PackError(
      'INVALID_MANIFEST',
      `AGY plugin directory '${resolvedPluginDir}' escapes plugins directory '${resolvedPluginsDir}'.`,
      { plugin_name: pluginName, plugins_dir: resolvedPluginsDir },
    );
  }
  return resolvedPluginDir;
}

interface AgyMarketplaceDocument {
  name: string;
  interface?: { displayName: string };
  plugins: MarketplacePluginEntry[];
}

function readMarketplaceDoc(filePath: string): AgyMarketplaceDocument {
  if (!fs.existsSync(filePath)) {
    return {
      name: OPL_LOCAL_MARKETPLACE_NAME,
      interface: { displayName: 'OPL Local Plugins' },
      plugins: [],
    };
  }
  try {
    const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8')) as Partial<AgyMarketplaceDocument>;
    return {
      name: typeof parsed.name === 'string' && parsed.name ? parsed.name : OPL_LOCAL_MARKETPLACE_NAME,
      interface: parsed.interface ?? { displayName: 'OPL Local Plugins' },
      plugins: Array.isArray(parsed.plugins) ? parsed.plugins : [],
    };
  } catch {
    return {
      name: OPL_LOCAL_MARKETPLACE_NAME,
      interface: { displayName: 'OPL Local Plugins' },
      plugins: [],
    };
  }
}

function writeAtomicUtf8(filePath: string, content: string, mode = 0o600): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
  const stage = `${filePath}.${process.pid}.${crypto.randomUUID()}.tmp`;
  try {
    fs.writeFileSync(stage, content, { flag: 'wx', mode });
    fs.renameSync(stage, filePath);
  } finally {
    fs.rmSync(stage, { force: true });
  }
}

function copyCarrierResource(
  packageRoot: string,
  source: string,
  destination: string,
  allowSymlinks: boolean,
  ancestors = new Set<string>(),
): void {
  let stat = fs.lstatSync(source);
  if (stat.isSymbolicLink()) {
    const relativePath = path.relative(packageRoot, source).split(path.sep).join('/');
    source = resolveSafePackagePath(packageRoot, relativePath, { allowSymlinks });
    stat = fs.statSync(source);
  }
  if (stat.isFile()) {
    fs.mkdirSync(path.dirname(destination), { recursive: true });
    fs.copyFileSync(source, destination, fs.constants.COPYFILE_FICLONE);
    return;
  }
  if (!stat.isDirectory() || ancestors.has(source) || isWithinDirectory(source, destination)) {
    throw new PackError('INVALID_INPUT', `Invalid or recursive AGY plugin resource at '${source}'.`);
  }
  ancestors.add(source);
  fs.mkdirSync(destination, { recursive: true });
  for (const entry of fs.readdirSync(source)) {
    copyCarrierResource(packageRoot, path.join(source, entry), path.join(destination, entry), allowSymlinks, ancestors);
  }
  ancestors.delete(source);
}

export function collectEnabledAgyOverlay(options: {
  readonly agyRoot?: string;
  readonly stateDir?: string;
  readonly env?: NodeJS.ProcessEnv;
} = {}): {
  readonly skillDirs: string[];
  readonly mcpServers: Record<string, Record<string, unknown>>;
} {
  const paths = getAgyCarrierPaths(options);
  const doc = readMarketplaceDoc(paths.marketplace_json);
  const skillDirs: string[] = [];
  const mcpServers: Record<string, Record<string, unknown>> = {};

  for (const entry of doc.plugins) {
    if (!entry?.name) continue;
    let pluginDir: string;
    try {
      pluginDir = resolveSafePluginTargetDir(paths.plugins_dir, entry.name);
    } catch {
      continue;
    }
    const skillsDir = path.join(pluginDir, 'skills');
    if (fs.existsSync(skillsDir) && fs.statSync(skillsDir).isDirectory()) {
      skillDirs.push(skillsDir);
    }
    const mcpPath = path.join(pluginDir, 'mcp.json');
    if (fs.existsSync(mcpPath) && fs.statSync(mcpPath).isFile()) {
      try {
        const parsed = JSON.parse(fs.readFileSync(mcpPath, 'utf8')) as {
          mcpServers?: Record<string, Record<string, unknown>>;
        };
        if (parsed?.mcpServers && typeof parsed.mcpServers === 'object') {
          for (const [serverId, config] of Object.entries(parsed.mcpServers)) {
            if (config && typeof config === 'object') {
              mcpServers[serverId] = config;
            }
          }
        }
      } catch {
        // Ignore malformed plugin mcp.json so one plugin cannot break others.
      }
    }
  }
  return { skillDirs, mcpServers };
}

export function syncAgyManagedHomeSettings(options: {
  readonly agyRoot?: string;
  readonly agyHome?: string;
  readonly stateDir?: string;
  readonly env?: NodeJS.ProcessEnv;
} = {}): { settings_path: string; skill_dir_count: number; mcp_server_count: number } {
  const paths = getAgyCarrierPaths(options);
  const overlay = collectEnabledAgyOverlay(options);
  let existing: Record<string, unknown> = {};
  if (fs.existsSync(paths.settings_json)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(paths.settings_json, 'utf8'));
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        existing = parsed as Record<string, unknown>;
      }
    } catch {
      existing = {};
    }
  }
  const nextSettings: Record<string, unknown> = {
    ...existing,
    skillDirs: overlay.skillDirs,
    mcpServers: overlay.mcpServers,
  };
  writeAtomicUtf8(paths.settings_json, `${JSON.stringify(nextSettings, null, 2)}\n`, 0o600);
  return {
    settings_path: paths.settings_json,
    skill_dir_count: overlay.skillDirs.length,
    mcp_server_count: Object.keys(overlay.mcpServers).length,
  };
}

export function mirrorUserInstructionsToAgyHome(options: {
  readonly content: string;
  readonly agyHome?: string;
  readonly stateDir?: string;
  readonly env?: NodeJS.ProcessEnv;
}): { readonly agy_home: string; readonly gemini_md_path: string; readonly agents_md_path: string } {
  const paths = getAgyCarrierPaths(options);
  let normalized = options.content.replaceAll('\r\n', '\n');
  if (normalized && !normalized.endsWith('\n')) normalized += '\n';
  writeAtomicUtf8(paths.gemini_instructions_md, normalized, 0o600);
  writeAtomicUtf8(paths.agents_instructions_md, normalized, 0o600);
  return {
    agy_home: paths.agy_home,
    gemini_md_path: paths.gemini_instructions_md,
    agents_md_path: paths.agents_instructions_md,
  };
}

export function projectPackageToAgyCarrier(input: {
  readonly manifest: OplPackageManifestV2;
  readonly installPath: string;
  readonly agyRoot?: string;
  readonly agyHome?: string;
  readonly stateDir?: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly allowSymlinksInSource?: boolean;
}): {
  readonly plugin_name: string;
  readonly plugin_dir: string;
  readonly carrier_paths: AgyCarrierPaths;
  readonly plugin_json: Record<string, unknown>;
} {
  const realInstall = fs.realpathSync(input.installPath);
  const allowSymlinks = input.allowSymlinksInSource ?? true;
  const pluginName = resolveAgyPluginName(input.manifest);
  const paths = getAgyCarrierPaths(input);
  const pluginDir = resolveSafePluginTargetDir(paths.plugins_dir, pluginName);

  const existingMarketplace = readMarketplaceDoc(paths.marketplace_json);
  const colliding = existingMarketplace.plugins.find(
    (p) => p.name === pluginName && p.opl_package_id !== input.manifest.identity.id,
  );
  if (colliding) {
    throw new PackError(
      'PACK_CODEX_SYNC_FAILED',
      `AGY plugin_name '${pluginName}' is already registered by package '${colliding.opl_package_id}'.`,
      {
        reason: 'plugin_name_collision',
        plugin_name: pluginName,
        existing_package_id: colliding.opl_package_id,
        package_id: input.manifest.identity.id,
      },
    );
  }

  const basePluginJson = buildCodexPluginJson(input.manifest);
  const pluginJson: Record<string, unknown> = {
    ...basePluginJson,
    name: pluginName,
  };
  const mcpJson = buildCodexMcpJson(input.manifest, realInstall, allowSymlinks);

  fs.mkdirSync(paths.plugins_dir, { recursive: true });
  const staging = fs.mkdtempSync(path.join(paths.plugins_dir, '.opl-agy-stage-'));
  const stagedPlugin = path.join(staging, 'next');
  const priorPlugin = path.join(staging, 'previous');
  try {
    fs.mkdirSync(path.join(stagedPlugin, '.agy-plugin'), { recursive: true });
    const pluginJsonText = `${JSON.stringify(pluginJson, null, 2)}\n`;
    fs.writeFileSync(path.join(stagedPlugin, '.agy-plugin', 'plugin.json'), pluginJsonText, 'utf8');
    fs.writeFileSync(path.join(stagedPlugin, 'plugin.json'), pluginJsonText, 'utf8');

    if (mcpJson) {
      fs.writeFileSync(
        path.join(stagedPlugin, 'mcp.json'),
        `${JSON.stringify(mcpJson, null, 2)}\n`,
        'utf8',
      );
    }

    for (const skill of input.manifest.provides?.skills ?? []) {
      const skillDir = resolveSafePackagePath(realInstall, skill.path, { allowSymlinks });
      resolveSafePackagePath(realInstall, `${normalizeRelativePosixPath(skill.path)}/SKILL.md`, {
        allowSymlinks,
      });
      copyCarrierResource(realInstall, skillDir, path.join(stagedPlugin, 'skills', skill.id), allowSymlinks);
    }

    const rootAssetsDir = path.join(realInstall, 'assets');
    if (fs.lstatSync(rootAssetsDir, { throwIfNoEntry: false })) {
      const resolvedAssets = resolveSafePackagePath(realInstall, 'assets', { allowSymlinks });
      if (fs.statSync(resolvedAssets).isDirectory()) {
        copyCarrierResource(realInstall, resolvedAssets, path.join(stagedPlugin, 'assets'), allowSymlinks);
      }
    }

    if (input.manifest.identity.icon) {
      const cleanIcon = normalizeRelativePosixPath(input.manifest.identity.icon);
      const resolvedIcon = resolveSafePackagePath(realInstall, cleanIcon, { allowSymlinks });
      if (!cleanIcon.startsWith('assets/')) {
        copyCarrierResource(realInstall, resolvedIcon, path.join(stagedPlugin, cleanIcon), allowSymlinks);
      }
    }

    if (fs.existsSync(pluginDir)) fs.renameSync(pluginDir, priorPlugin);
    try {
      fs.renameSync(stagedPlugin, pluginDir);
    } catch (error) {
      if (fs.existsSync(priorPlugin)) fs.renameSync(priorPlugin, pluginDir);
      throw error;
    }
    fs.rmSync(priorPlugin, { recursive: true, force: true });
  } finally {
    if (!fs.existsSync(priorPlugin)) fs.rmSync(staging, { recursive: true, force: true });
  }

  const doc = readMarketplaceDoc(paths.marketplace_json);
  const filtered = doc.plugins.filter(
    (p) => p.name !== pluginName && p.opl_package_id !== input.manifest.identity.id,
  );
  filtered.push({
    name: pluginName,
    source: {
      source: 'local',
      path: `./plugins/${pluginName}`,
    },
    policy: {
      installation: 'AVAILABLE',
      authentication: 'ON_INSTALL',
    },
    opl_package_id: input.manifest.identity.id,
    version: input.manifest.identity.version,
  });
  filtered.sort((a, b) => a.name.localeCompare(b.name));
  doc.plugins = filtered;
  writeAtomicUtf8(paths.marketplace_json, `${JSON.stringify(doc, null, 2)}\n`, 0o644);
  syncAgyManagedHomeSettings(input);

  return {
    plugin_name: pluginName,
    plugin_dir: pluginDir,
    carrier_paths: paths,
    plugin_json: pluginJson,
  };
}

export function removeAgyCarrierProjection(input: {
  readonly packageId: string;
  readonly pluginName?: string;
  readonly agyRoot?: string;
  readonly agyHome?: string;
  readonly stateDir?: string;
  readonly env?: NodeJS.ProcessEnv;
}): { removed: boolean; remaining_plugins: number } {
  const paths = getAgyCarrierPaths(input);
  const doc = readMarketplaceDoc(paths.marketplace_json);
  const matching = doc.plugins.filter(
    (p) => p.opl_package_id === input.packageId || (input.pluginName && p.name === input.pluginName),
  );
  const namesToDelete = new Set<string>(matching.map((p) => p.name));
  if (input.pluginName) namesToDelete.add(input.pluginName);
  namesToDelete.add(input.packageId);

  let removed = false;
  for (const name of namesToDelete) {
    let dir: string;
    try {
      dir = resolveSafePluginTargetDir(paths.plugins_dir, name);
    } catch {
      continue;
    }
    if (fs.existsSync(dir)) {
      fs.rmSync(dir, { recursive: true, force: true });
      removed = true;
    }
  }

  const nextPlugins = doc.plugins.filter(
    (p) => p.opl_package_id !== input.packageId && !namesToDelete.has(p.name),
  );
  if (nextPlugins.length !== doc.plugins.length) {
    removed = true;
    doc.plugins = nextPlugins;
    writeAtomicUtf8(paths.marketplace_json, `${JSON.stringify(doc, null, 2)}\n`, 0o644);
  }
  if (removed || fs.existsSync(paths.settings_json)) {
    syncAgyManagedHomeSettings(input);
  }
  return { removed, remaining_plugins: nextPlugins.length };
}
