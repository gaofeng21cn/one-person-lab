import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { PackError } from '../errors.ts';
import { CODEX_PLUGIN_NAME_REGEX } from '../manifest/schema.ts';
import { isWithinDirectory, resolveSafePackagePath } from '../manifest/validate.ts';

export const OPL_LOCAL_MARKETPLACE_NAME = 'opl-local';

export interface MarketplacePluginEntry {
  readonly name: string;
  readonly source: {
    readonly source: 'local';
    readonly path: string;
  };
  readonly policy: {
    readonly installation: 'AVAILABLE';
    readonly authentication: 'ON_INSTALL';
  };
  readonly opl_package_id: string;
  readonly version: string;
}

export interface MarketplaceDocument {
  name: string;
  interface?: { displayName: string };
  plugins: MarketplacePluginEntry[];
}

export function assertSafeCodexPluginName(pluginName: string): string {
  const trimmed = pluginName.trim();
  if (
    !trimmed
    || trimmed.length > 128
    || trimmed.includes('..')
    || trimmed.includes('/')
    || trimmed.includes('\\')
    || !CODEX_PLUGIN_NAME_REGEX.test(trimmed)
  ) {
    throw new PackError(
      'INVALID_MANIFEST',
      `Unsafe Codex plugin_name '${pluginName}': must match ${CODEX_PLUGIN_NAME_REGEX.source} without path traversal.`,
      { plugin_name: pluginName },
    );
  }
  return trimmed;
}

export function resolveSafePluginTargetDir(pluginsDir: string, pluginName: string, label = 'Codex'): string {
  const safeName = assertSafeCodexPluginName(pluginName);
  const resolvedPluginsDir = path.resolve(pluginsDir);
  const resolvedPluginDir = path.resolve(resolvedPluginsDir, safeName);
  if (!isWithinDirectory(resolvedPluginsDir, resolvedPluginDir) || resolvedPluginDir === resolvedPluginsDir) {
    throw new PackError(
      'INVALID_MANIFEST',
      `${label} plugin directory '${resolvedPluginDir}' escapes plugins directory '${resolvedPluginsDir}'.`,
      { plugin_name: pluginName, plugins_dir: resolvedPluginsDir },
    );
  }
  return resolvedPluginDir;
}

export function readMarketplaceDoc(filePath: string): MarketplaceDocument {
  if (!fs.existsSync(filePath)) {
    return {
      name: OPL_LOCAL_MARKETPLACE_NAME,
      interface: { displayName: 'OPL Local Plugins' },
      plugins: [],
    };
  }
  try {
    const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8')) as Partial<MarketplaceDocument>;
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

export function writeAtomicUtf8(filePath: string, content: string, mode = 0o600): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
  const stage = `${filePath}.${process.pid}.${crypto.randomUUID()}.tmp`;
  try {
    fs.writeFileSync(stage, content, { flag: 'wx', mode });
    fs.renameSync(stage, filePath);
  } finally {
    fs.rmSync(stage, { force: true });
  }
}

export function copyCarrierResource(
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
    throw new PackError('INVALID_INPUT', `Invalid or recursive carrier plugin resource at '${source}'.`);
  }
  ancestors.add(source);
  fs.mkdirSync(destination, { recursive: true });
  for (const entry of fs.readdirSync(source)) {
    copyCarrierResource(packageRoot, path.join(source, entry), path.join(destination, entry), allowSymlinks, ancestors);
  }
  ancestors.delete(source);
}

export function linkSkillDirSymlink(sourceDir: string, targetDir: string): void {
  fs.mkdirSync(path.dirname(targetDir), { recursive: true });
  const existing = fs.lstatSync(targetDir, { throwIfNoEntry: false });
  if (existing) {
    if (existing.isSymbolicLink()) {
      try {
        if (fs.realpathSync(targetDir) === fs.realpathSync(sourceDir)) return;
      } catch {
        // Re-link dangling symlink.
      }
      fs.unlinkSync(targetDir);
    } else {
      fs.rmSync(targetDir, { recursive: true, force: true });
    }
  }
  fs.symlinkSync(sourceDir, targetDir, 'junction');
}
