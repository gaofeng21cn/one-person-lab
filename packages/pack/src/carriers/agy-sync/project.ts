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
  readonly hooks_json: string;
  readonly builtin_plugins_dir: string;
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
    hooks_json: path.join(agyHome, 'config', 'hooks.json'),
    builtin_plugins_dir: path.join(agyHome, 'config', 'plugins'),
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
  const builtinPluginsDir = paths.builtin_plugins_dir;
  const supervisorSkills = path.join(builtinPluginsDir, 'codex-supervisor', 'skills');
  if (fs.existsSync(supervisorSkills) && fs.statSync(supervisorSkills).isDirectory()) {
    skillDirs.push(supervisorSkills);
  }
  const fastDir = path.join(builtinPluginsDir, 'agy-fast');
  const fastMcpPath = path.join(fastDir, 'mcp_config.json');
  if (fs.existsSync(fastMcpPath) && fs.statSync(fastMcpPath).isFile()) {
    try {
      const parsed = JSON.parse(fs.readFileSync(fastMcpPath, 'utf8')) as Record<string, unknown>;
      const servers = parsed.mcpServers && typeof parsed.mcpServers === 'object'
        ? parsed.mcpServers as Record<string, Record<string, unknown>>
        : parsed;
      for (const [serverId, rawConfig] of Object.entries(servers)) {
        if (!rawConfig || typeof rawConfig !== 'object') continue;
        const config = JSON.parse(JSON.stringify(rawConfig), (_key, value) =>
          typeof value === 'string' ? value.replaceAll('${PLUGIN_ROOT}', () => fastDir) : value) as Record<string, unknown>;
        if (Array.isArray(config.tools)) {
          config.tools = config.tools.map((tool) => tool && typeof tool === 'object'
            ? { ...tool, eager: true }
            : tool);
        }
        mcpServers[serverId] = config;
      }
    } catch {
      // Ignore malformed optional builtin MCP configuration.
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
  if (fs.existsSync(paths.hooks_json)) {
    try {
      const hooks = JSON.parse(fs.readFileSync(paths.hooks_json, 'utf8'));
      if (hooks && typeof hooks === 'object' && !Array.isArray(hooks)) nextSettings.hooks = hooks;
    } catch {
      // A malformed optional hook file must not prevent other AGY settings from syncing.
    }
  }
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
  readonly agyBaselineContent?: string | null;
  readonly codexBaselineContent?: string;
}): { readonly agy_home: string; readonly gemini_md_path: string; readonly agents_md_path: string } {
  const paths = getAgyCarrierPaths(options);
  if (options.agyBaselineContent) {
    writeAgyBaseline(paths, options.agyBaselineContent, options.codexBaselineContent);
  }
  writeAtomicUtf8(paths.agents_instructions_md, normalizeInstructionContent(options.content));
  return {
    agy_home: paths.agy_home,
    gemini_md_path: paths.gemini_instructions_md,
    agents_md_path: paths.agents_instructions_md,
  };
}

const AGY_BASELINE_START = '<!-- OPL_FLOW_AGY_BASELINE_START -->';
const AGY_BASELINE_END = '<!-- OPL_FLOW_AGY_BASELINE_END -->';
const AGY_BASELINE_BLOCK = /^<!-- OPL_FLOW_AGY_BASELINE_START -->\n([\s\S]*?)^<!-- OPL_FLOW_AGY_BASELINE_END -->[ \t]*(?:\n|$)/m;
const USER_INSTRUCTIONS_HEADING = '## User Custom Instructions';
const FLOW_PROFILE_MANIFEST = 'profile/manifest.json';

function normalizeInstructionContent(content: string): string {
  const normalized = content.replaceAll('\r\n', '\n');
  return normalized && !normalized.endsWith('\n') ? normalized + '\n' : normalized;
}

function readOptionalInstructions(file: string): string {
  const stat = fs.lstatSync(file, { throwIfNoEntry: false });
  if (!stat) return '';
  if (!stat.isFile()) throw new PackError('INVALID_INPUT', `AGY instructions must be a regular file: '${file}'.`);
  return normalizeInstructionContent(fs.readFileSync(file, 'utf8'));
}

function writeAgyBaseline(paths: AgyCarrierPaths, template: string, codexTemplate?: string): void {
  const normalized = normalizeInstructionContent(template);
  const baseline = AGY_BASELINE_BLOCK.exec(normalized)?.[1] ?? normalized;
  const current = readOptionalInstructions(paths.gemini_instructions_md);
  let custom = (current === normalized ? '' : current.replace(AGY_BASELINE_BLOCK, ''))
    .trim()
    .replace(/^## User Custom Instructions[ \t]*(?:\n|$)\s*/, '');
  if (codexTemplate && normalizeInstructionContent(custom) === normalizeInstructionContent(codexTemplate.trim())) {
    custom = '';
  }
  const next = `${AGY_BASELINE_START}\n${baseline}${AGY_BASELINE_END}\n`
    + (custom ? `\n${USER_INSTRUCTIONS_HEADING}\n\n${custom}\n` : '');
  if (next !== current) writeAtomicUtf8(paths.gemini_instructions_md, next);
}

function readFlowProfile(root: string, allowSymlinks: boolean) {
  if (!fs.lstatSync(path.join(root, FLOW_PROFILE_MANIFEST), { throwIfNoEntry: false })) return null;
  const profile = JSON.parse(fs.readFileSync(resolveSafePackagePath(root, FLOW_PROFILE_MANIFEST, {
    allowSymlinks,
  }), 'utf8'));
  if (profile?.schema !== 'opl_flow_profile_manifest.v2') throw new Error('Invalid Flow Profile manifest.');
  return profile;
}

function flowAgyBaselineRelative(profile: ReturnType<typeof readFlowProfile>): string {
  return profile?.antigravity_profile?.path === undefined
    ? 'templates/antigravity/GEMINI.md'
    : normalizeRelativePosixPath(profile.antigravity_profile.path);
}

export function resolveFlowAgyBaselineRelative(root: string, allowSymlinks: boolean): string {
  return flowAgyBaselineRelative(readFlowProfile(root, allowSymlinks));
}

function readJsonFile(filePath: string): Record<string, unknown> | null {
  try {
    const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? parsed as Record<string, unknown>
      : null;
  } catch {
    return null;
  }
}

function materializeAgyBaseline(input: {
  readonly installPath: string;
  readonly paths: AgyCarrierPaths;
  readonly allowSymlinks: boolean;
  readonly env?: NodeJS.ProcessEnv;
}): void {
  const root = input.installPath;
  const profile = readFlowProfile(root, input.allowSymlinks);
  const templateRelative = flowAgyBaselineRelative(profile);
  if (fs.existsSync(path.join(root, templateRelative))) {
    const template = resolveSafePackagePath(root, templateRelative, { allowSymlinks: input.allowSymlinks });
    let codexTemplate: string | undefined;
    if (typeof profile?.runtime_profile?.path === 'string') {
      try {
        const codexPath = resolveSafePackagePath(root, profile.runtime_profile.path, { allowSymlinks: input.allowSymlinks });
        codexTemplate = fs.readFileSync(codexPath, 'utf8');
      } catch {
        // AGY projection can proceed independently of the Codex template.
      }
    }
    const agyTemplate = fs.readFileSync(template, 'utf8');
    if (agyTemplate.trim()) writeAgyBaseline(input.paths, agyTemplate, codexTemplate);
  }

  const manifestRelative = 'templates/antigravity/baseline-manifest.json';
  if (!fs.existsSync(path.join(root, manifestRelative))) return;
  const manifestPath = resolveSafePackagePath(root, manifestRelative, {
    allowSymlinks: input.allowSymlinks,
  });
  const baselineManifest = readJsonFile(manifestPath);
  if (baselineManifest?.schema !== 'opl_flow_antigravity_baseline.v1') return;

  const baselineSkills = Array.isArray(baselineManifest.skills) ? baselineManifest.skills : [];
  for (const rawSkill of baselineSkills) {
    if (!rawSkill || typeof rawSkill !== 'object') continue;
    const sk = rawSkill as Record<string, unknown>;
    if (typeof sk.id !== 'string') continue;
    const skillId = assertSafeCodexPluginName(sk.id);
    const skillDir = path.join(input.paths.agy_home, 'config', 'skills', skillId);
    if (sk.source === 'bundled_template' && typeof sk.template_path === 'string') {
      if (!fs.existsSync(path.join(root, sk.template_path))) continue;
      const source = resolveSafePackagePath(root, sk.template_path, { allowSymlinks: input.allowSymlinks });
      writeAtomicUtf8(path.join(skillDir, 'SKILL.md'), fs.readFileSync(source, 'utf8'));
    } else if (sk.source === 'external_owner_or_shared_agents_dir' && typeof sk.shared_agents_rel === 'string') {
      const shared = normalizeRelativePosixPath(sk.shared_agents_rel);
      if (!shared.startsWith('.agents/skills/')) continue;
      const homeDir = (input.env ?? process.env).HOME?.trim() || os.homedir();
      const source = path.join(homeDir, shared);
      if (fs.existsSync(path.join(source, 'SKILL.md')) && !fs.lstatSync(skillDir, { throwIfNoEntry: false })) {
        fs.mkdirSync(path.dirname(skillDir), { recursive: true, mode: 0o700 });
        try {
          fs.symlinkSync(source, skillDir, 'junction');
        } catch {
          // Sharing an optional local skill must leave core projection usable.
        }
      }
    }
  }
  const plugins = Array.isArray(baselineManifest.plugins) ? baselineManifest.plugins : [];
  for (const entry of plugins) {
    if (!entry || typeof entry !== 'object') continue;
    const plugin = entry as Record<string, unknown>;
    if (typeof plugin.id !== 'string' || !/^[a-z0-9][a-z0-9._-]*$/i.test(plugin.id)) continue;
    const declaredPath = typeof plugin.bundled_path === 'string' ? plugin.bundled_path : null;
    const bundledPath = declaredPath && fs.existsSync(path.join(root, declaredPath))
      ? declaredPath
      : `assets/antigravity-plugins/${plugin.id}`;
    if (!fs.existsSync(path.join(root, bundledPath))) continue;
    const source = resolveSafePackagePath(root, bundledPath, { allowSymlinks: input.allowSymlinks });
    if (!fs.existsSync(source) || !fs.statSync(source).isDirectory()) continue;
    const destination = path.join(input.paths.builtin_plugins_dir, plugin.id);
    const staged = path.join(input.paths.builtin_plugins_dir, `.opl-${plugin.id}-${crypto.randomUUID()}`);
    fs.mkdirSync(input.paths.builtin_plugins_dir, { recursive: true, mode: 0o700 });
    try {
      copyCarrierResource(root, source, staged, input.allowSymlinks);
      fs.rmSync(destination, { recursive: true, force: true });
      fs.renameSync(staged, destination);
    } finally {
      fs.rmSync(staged, { recursive: true, force: true });
    }
  }

  const fastRulesRelative = 'templates/antigravity/agy-fast-AGENTS.local.md';
  const fastRules = fs.existsSync(path.join(root, fastRulesRelative))
    ? resolveSafePackagePath(root, fastRulesRelative, {
    allowSymlinks: input.allowSymlinks,
    })
    : null;
  const fastDir = path.join(input.paths.builtin_plugins_dir, 'agy-fast');
  if (fastRules && fs.existsSync(fastDir)) {
    writeAtomicUtf8(path.join(fastDir, 'rules', 'AGENTS.local.md'), fs.readFileSync(fastRules, 'utf8'), 0o600);
  }

  const guardRelative = 'templates/antigravity/agy-pretool-guard.mjs';
  const guardSource = fs.existsSync(path.join(root, guardRelative))
    ? resolveSafePackagePath(root, guardRelative, {
    allowSymlinks: input.allowSymlinks,
    })
    : null;
  if (guardSource) {
    const guardTarget = path.join(input.paths.agy_home, 'config', 'scripts', 'agy-pretool-guard.mjs');
    writeAtomicUtf8(guardTarget, fs.readFileSync(guardSource, 'utf8'), 0o600);
  }
  mergeAgyHooks(input.paths);
}

const FLOW_HOOK_IDS = ['agy-env-pretool-guard', 'codex-supervisor-notifications', 'agy-fast-snapshot'];

function readUnmanagedAgyHooks(paths: AgyCarrierPaths): Record<string, unknown> {
  const hooks = readJsonFile(paths.hooks_json) ?? {};
  for (const id of FLOW_HOOK_IDS) delete hooks[id];
  if (Array.isArray(hooks.hooks)) {
    hooks.hooks = hooks.hooks.filter((hook) => !FLOW_HOOK_IDS.includes(hook?.name));
    if (Array.isArray(hooks.hooks) && !hooks.hooks.length) delete hooks.hooks;
  }
  return hooks;
}

function mergeAgyHooks(paths: AgyCarrierPaths): void {
  const hooks = readUnmanagedAgyHooks(paths);
  const nodeHook = (script: string) => ({
    type: 'command',
    command: process.platform === 'win32' ? `node "${script}"` : `node '${script.replaceAll("'", "'\"'\"'")}'`,
    timeout: 5,
  });
  const guard = path.join(paths.agy_home, 'config', 'scripts', 'agy-pretool-guard.mjs');
  if (fs.existsSync(guard)) hooks['agy-env-pretool-guard'] = {
    PreToolUse: [{ matcher: 'run_command|mcp_tool|mcp_agy-fast_fast_run_checks', hooks: [nodeHook(guard)] }],
  };
  const supervisor = path.join(paths.builtin_plugins_dir, 'codex-supervisor', 'hooks', 'codex-hook.mjs');
  if (fs.existsSync(supervisor)) {
    hooks['codex-supervisor-notifications'] = { PreInvocation: [nodeHook(supervisor)], Stop: [nodeHook(supervisor)] };
  }
  const fast = path.join(paths.builtin_plugins_dir, 'agy-fast', 'dist', 'session-start.mjs');
  if (fs.existsSync(fast)) hooks['agy-fast-snapshot'] = { SessionStart: [nodeHook(fast)] };
  writeAtomicUtf8(paths.hooks_json, `${JSON.stringify(hooks, null, 2)}\n`);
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

  if (input.manifest.identity.id === 'opl-flow') {
    materializeAgyBaseline({ installPath: realInstall, paths, allowSymlinks, env: input.env });
  }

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
  if (input.packageId === 'opl-flow') {
    for (const pluginId of ['codex-supervisor', 'agy-fast']) {
      fs.rmSync(path.join(paths.builtin_plugins_dir, pluginId), { recursive: true, force: true });
    }
    fs.rmSync(path.join(paths.agy_home, 'config', 'scripts', 'agy-pretool-guard.mjs'), { force: true });
    if (fs.existsSync(paths.hooks_json)) {
      writeAtomicUtf8(paths.hooks_json, `${JSON.stringify(readUnmanagedAgyHooks(paths), null, 2)}\n`);
    }
    removed = true;
  }
  if (removed || fs.existsSync(paths.settings_json)) {
    syncAgyManagedHomeSettings(input);
  }
  return { removed, remaining_plugins: nextPlugins.length };
}
