import type { OplPackageManifestV2 } from '../../manifest/schema.ts';
import type { AgySyncProjectionResult } from '../../types.ts';
import {
  getAgyCarrierPaths,
  projectPackageToAgyCarrier,
  removeAgyCarrierProjection,
  resolveAgyPluginName,
  shouldSyncToAgy,
} from './project.ts';

export interface AgyCommandResult {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
}

export interface AgyCarrierRunner {
  run(args: readonly string[], env?: NodeJS.ProcessEnv): Promise<AgyCommandResult>;
}

export interface SyncPackageToAgyOptions {
  readonly manifest: OplPackageManifestV2;
  readonly installPath: string;
  readonly enabled: boolean;
  readonly action: 'install' | 'update' | 'link' | 'sync';
  readonly agyRoot?: string;
  readonly agyHome?: string;
  readonly stateDir?: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly runner?: AgyCarrierRunner;
}

export async function syncPackageToAgy(
  options: SyncPackageToAgyOptions,
): Promise<AgySyncProjectionResult> {
  const paths = getAgyCarrierPaths(options);
  const pluginName = resolveAgyPluginName(options.manifest);

  if (!shouldSyncToAgy(options.manifest)) {
    return {
      package_id: options.manifest.identity.id,
      plugin_name: pluginName,
      synced: false,
      skipped_reason: 'no_agy_surface',
      agy_root: paths.agy_root,
      marketplace_manifest_path: paths.marketplace_json,
      plugin_dir: null,
      settings_path: paths.settings_json,
    };
  }

  if (!options.enabled) {
    removeAgyCarrierProjection({
      packageId: options.manifest.identity.id,
      pluginName,
      agyRoot: options.agyRoot,
      agyHome: options.agyHome,
      stateDir: options.stateDir,
      env: options.env,
    });
    if (options.runner) {
      await options.runner.run(['plugin', 'disable', pluginName], options.env).catch(() => undefined);
    }
    return {
      package_id: options.manifest.identity.id,
      plugin_name: pluginName,
      synced: false,
      skipped_reason: 'sync_disabled',
      agy_root: paths.agy_root,
      marketplace_manifest_path: paths.marketplace_json,
      plugin_dir: null,
      settings_path: paths.settings_json,
    };
  }

  const projected = projectPackageToAgyCarrier({
    manifest: options.manifest,
    installPath: options.installPath,
    agyRoot: options.agyRoot,
    agyHome: options.agyHome,
    stateDir: options.stateDir,
    env: options.env,
    allowSymlinksInSource: options.action === 'link' || options.action === 'sync',
  });

  if (options.runner) {
    await options.runner.run(['plugin', 'install', projected.plugin_dir], options.env).catch(() => undefined);
  }

  return {
    package_id: options.manifest.identity.id,
    plugin_name: projected.plugin_name,
    synced: true,
    agy_root: projected.carrier_paths.agy_root,
    marketplace_manifest_path: projected.carrier_paths.marketplace_json,
    plugin_dir: projected.plugin_dir,
    settings_path: projected.carrier_paths.settings_json,
  };
}

export async function unsyncPackageFromAgy(options: {
  readonly packageId: string;
  readonly pluginName?: string;
  readonly agyRoot?: string;
  readonly agyHome?: string;
  readonly stateDir?: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly runner?: AgyCarrierRunner;
}): Promise<{ removed: boolean; remaining_plugins: number }> {
  const result = removeAgyCarrierProjection(options);
  if (options.runner && options.pluginName) {
    await options.runner.run(['plugin', 'uninstall', options.pluginName], options.env).catch(() => undefined);
  }
  return result;
}
