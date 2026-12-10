import { sharedPanelEntry } from '@opl/mcp-app-shared/bridge';
import fs from 'node:fs';
import path from 'node:path';
import semver from 'semver';
import {
  assertRequiredPackageDependency,
  resolveCodexPluginName,
  resolveSafePackagePath,
  shouldSyncToAgy,
  shouldSyncToCodex,
  verifyManifestPathsExist,
  type InstalledPackageRecord,
  type PackStore,
} from '@opl/pack';

import { isOfficialCatalogPackage, projectCatalogEntries, type SoftwareCatalogSnapshot } from './package-catalog.ts';
import type { readAppPackagePreferences } from './app-package-preferences.ts';
import { readSupplementalProfileReceipt } from './package-supplemental.ts';

const MAX_INLINE_PACKAGE_ICON_BYTES = 256 * 1024;
const installedSizeCache = new Map<string, number | undefined>();

function measureInstalledDirectoryBytesCached(pkg: InstalledPackageRecord): number | undefined {
  const key = `${pkg.package_id}\0${pkg.version}\0${pkg.content_digest}\0${pkg.install_path}`;
  if (installedSizeCache.has(key)) return installedSizeCache.get(key);
  let total = 0;
  let visited = 0;
  const pending = [pkg.install_path];
  try {
    while (pending.length) {
      const current = pending.pop()!;
      const stat = fs.lstatSync(current, { throwIfNoEntry: false });
      if (!stat) continue;
      if (stat.isFile()) {
        total += stat.size;
      } else if (stat.isDirectory()) {
        const dir = fs.opendirSync(current);
        try {
          for (let entry = dir.readSync(); entry; entry = dir.readSync()) {
            if (entry.name === '.git' || entry.name === '.cache') continue;
            if (++visited > 4_096) {
              pending.length = 0;
              break;
            }
            if (entry.isFile() || entry.isDirectory()) {
              pending.push(path.join(current, entry.name));
            }
          }
        } finally {
          dir.closeSync();
        }
      }
    }
  } catch {
    total = 0;
  }
  const value = total > 0 ? total : undefined;
  if (installedSizeCache.size >= 256) {
    const oldest = installedSizeCache.keys().next().value;
    if (oldest !== undefined) installedSizeCache.delete(oldest);
  }
  installedSizeCache.set(key, value);
  return value;
}

function detectSafeRasterMime(bytes: Buffer): 'image/png' | 'image/webp' | 'image/jpeg' | undefined {
  if (
    bytes.length >= 8
    && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47
    && bytes[4] === 0x0d && bytes[5] === 0x0a && bytes[6] === 0x1a && bytes[7] === 0x0a
  ) {
    return 'image/png';
  }
  if (
    bytes.length >= 12
    && bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46
    && bytes[8] === 0x57 && bytes[9] === 0x45 && bytes[10] === 0x42 && bytes[11] === 0x50
  ) {
    return 'image/webp';
  }
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return 'image/jpeg';
  }
  return undefined;
}

function readSafePackageIconDataUrl(pkg: InstalledPackageRecord): string | undefined {
  const iconRel = pkg.manifest.identity.icon;
  if (!iconRel) return undefined;
  try {
    const absIcon = resolveSafePackagePath(pkg.install_path, iconRel, {
      allowSymlinks: pkg.install_mode === 'dev_link',
    });
    const stat = fs.statSync(absIcon);
    if (!stat.isFile() || stat.size <= 0 || stat.size > MAX_INLINE_PACKAGE_ICON_BYTES) {
      return undefined;
    }
    const bytes = fs.readFileSync(absIcon);
    if (bytes.length > MAX_INLINE_PACKAGE_ICON_BYTES) return undefined;
    const mime = detectSafeRasterMime(bytes);
    if (!mime) return undefined;
    return `data:${mime};base64,${bytes.toString('base64')}`;
  } catch {
    return undefined;
  }
}

type AppPreferences = ReturnType<typeof readAppPackagePreferences>;

function defineAction(id: string, label: string, fields: string[], confirmation: boolean) {
  return {
    action_id: id,
    label,
    owner: 'opl-framework',
    route: 'opld app.action.execute',
    payload_fields: fields,
    confirmation_required: confirmation,
    dry_run_supported: true,
  };
}

const toggle = defineAction('package_app_set_enabled', 'Enable in OPL App', ['package_id', 'enabled'], false);
const preferences = defineAction('agent_package_preferences_set', 'Edit home shortcut', ['package_id', 'shortcut_id'], false);
const uninstall = defineAction('agent_package_uninstall', 'Uninstall', ['package_id'], true);
const contribution = defineAction('package_contribution_execute', 'Run package action', ['package_id', 'ref'], false);

const install = defineAction('agent_package_install', 'Install', ['package_id'], true);
const update = defineAction('agent_package_update', 'Update', ['package_id'], true);
const repair = defineAction('agent_package_repair', 'Repair', ['package_id'], true);
const updates = defineAction('settings_apply_opl_packages', 'Update packages', [], true);
const supplementalInstall = defineAction('package_supplemental_install', 'Install offline accelerator pack', ['package_id', 'profile_id'], true);
const supplementalUninstall = defineAction('package_supplemental_uninstall', 'Remove offline accelerator pack', ['package_id', 'profile_id'], true);
export const packageActions = [install, update, repair, toggle, preferences, uninstall, contribution, updates,
  supplementalInstall, supplementalUninstall,
  defineAction('package_operation_start', 'Start Package operation', ['action_id', 'package_id'], true),
  defineAction('package_operation_cancel', 'Cancel Package operation', ['operation_id'], false)];

function rowAction(definition: ReturnType<typeof defineAction>, semantic: string, payload: Record<string, unknown>) {
  return {
    action_id: definition.action_id,
    action_ref: 'app_state.actions#' + definition.action_id,
    semantic,
    payload,
    required_payload_fields: definition.payload_fields,
    confirmation_required: definition.confirmation_required,
  };
}

function projectHomeShortcuts(pkg: InstalledPackageRecord, prefs: AppPreferences, enabled: boolean) {
  const skills = pkg.manifest.provides?.skills ?? [];
  const defaults = skills.filter(skill => skill.exposure !== 'opt_in');
  return (pkg.manifest.identity.home_shortcuts ?? []).map((shortcut, index) => {
    const preference = prefs.shortcuts.get(pkg.package_id)?.get(shortcut.id);
    // Agent aliases and skill ids can differ. Resolve the declared target to
    // the installed carrier's unique default skill when no exact match exists.
    const skill = skills.find(entry => entry.id === shortcut.target.ref)
      ?? (defaults.length === 1 ? defaults[0] : undefined);
    const entryId = resolveCodexPluginName(pkg.manifest) + ':' + (skill?.id ?? '');
    const route = enabled && pkg.carrier_synced && shortcut.target.kind === 'agent' && skill
      ? {
          route_kind: 'agent_package_shortcut',
          executor: 'codex_cli',
          codex_visible_entry: entryId,
          entry_id: entryId,
          supported_executors: ['codex_cli', 'agy_cli'] as const,
        }
      : undefined;
    return {
      visible: preference?.visible ?? shortcut.default_visible ?? false,
      skill: route ? skill : undefined,
      shortcut: {
        shortcut_id: shortcut.id,
        label_i18n: shortcut.label,
        default_visible: shortcut.default_visible ?? false,
        user_configurable: true,
        sort_order: preference?.sort_order ?? index,
        ...(route ? { route } : {}),
      },
    };
  });
}

export function projectPackageCurrentness(packageId: string, installed: string, selected?: string) {
  const currentness = selected === undefined || !semver.valid(selected) || !semver.valid(installed) ? 'unknown'
    : semver.gt(selected, installed) ? 'update_available' : 'current';
  return {
    package_currentness: currentness,
    update: currentness === 'update_available' ? rowAction(update, 'update', { package_id: packageId }) : undefined,
  };
}

function filesPresent(pkg: InstalledPackageRecord) {
  try {
    if (!fs.statSync(pkg.install_path).isDirectory()) return false;
    verifyManifestPathsExist(pkg.install_path, pkg.manifest, { allowSymlinks: pkg.install_mode === 'dev_link' });
    return true;
  } catch {
    return false;
  }
}

export function projectPackageDirectory(
  installed: readonly InstalledPackageRecord[], prefs: AppPreferences, catalog: SoftwareCatalogSnapshot,
  store: Pick<PackStore, 'getInstallSource'>, stateDir?: string,
) {
  const installedById = new Map(installed.map(pkg => [pkg.package_id, pkg]));
  const requiredByMap = new Map<string, string[]>();
  for (const consumer of installed) {
    for (const dep of consumer.manifest.dependencies?.packages ?? []) {
      const list = requiredByMap.get(dep.id) ?? [];
      if (!list.includes(consumer.package_id)) {
        list.push(consumer.package_id);
        requiredByMap.set(dep.id, list);
      }
    }
  }
  const entries = installed.map(pkg => {
    const { identity, ui } = pkg.manifest;
    const appEnabled = prefs.enabled.get(pkg.package_id) ?? true;
    const enabled = pkg.enabled && appEnabled;
    const resolvedShortcuts = projectHomeShortcuts(pkg, prefs, enabled);
    const home = resolvedShortcuts.map(({ shortcut }) => shortcut);
    const apps = ui?.mcp_apps ?? [];
    const miniApp = enabled && apps.length === 1
      ? { resource_uri: apps[0]!.resource_uri, arguments: {} }
      : sharedPanelEntry({ package_id: pkg.package_id, enabled, ui });
    const availableActions = [
      rowAction(toggle, 'app_enabled', { package_id: pkg.package_id, enabled: !appEnabled }),
    ];
    if (enabled && home.length) availableActions.push(rowAction(preferences, 'preferences', { package_id: pkg.package_id }));
    if (pkg.origin !== 'external') availableActions.push(rowAction(uninstall, 'uninstall', { package_id: pkg.package_id }));
    const rawDescription = identity.description ?? identity.summary;
    const catalogEntry = catalog.entries.get(pkg.package_id);
    const presentOnDisk = filesPresent(pkg);
    const managed = pkg.origin === 'opl' && pkg.install_mode === 'release';
    const updateSource = managed ? store.getInstallSource(pkg.package_id) : null;
    const hasOfficialSource = updateSource?.kind === 'official' && updateSource.package_id === pkg.package_id;
    const officialRepository = isOfficialCatalogPackage(catalog, pkg.package_id, identity.repository);
    const official = officialRepository || hasOfficialSource;
    const catalogHasNewerVersion = Boolean(
      catalogEntry?.selected_version
      && semver.valid(catalogEntry.selected_version)
      && semver.valid(pkg.version)
      && semver.gt(catalogEntry.selected_version, pkg.version),
    );
    const preferCatalogName = Boolean(
      catalogEntry && (official || !presentOnDisk) && (catalogHasNewerVersion || !presentOnDisk),
    );
    const catalogDisplayNameI18n: Record<string, string> = catalogEntry
      ? {
          ...(catalogEntry.display_name ? { 'en-US': catalogEntry.display_name } : {}),
          ...(catalogEntry.display_name_i18n ?? {}),
        }
      : {};
    const mergedDisplayNameI18n = preferCatalogName
      ? { ...identity.name, ...catalogDisplayNameI18n }
      : { ...catalogDisplayNameI18n, ...identity.name };
    const mergedDescriptionI18n: Record<string, string> = {
      ...(catalogEntry?.description_i18n ?? {}),
      ...(identity.summary ?? {}),
      ...rawDescription,
    };
    const descZh = identity.description?.['zh-CN']?.trim();
    const descEn = identity.description?.['en-US']?.trim();
    if (descZh && descEn && descZh === descEn && /^[\x00-\x7F]+$/.test(descZh)) {
      const zhFallback = [
        identity.summary?.['zh-CN'],
        catalogEntry?.description_i18n?.['zh-CN'],
        identity.routing_summary?.['zh-CN'],
      ].find(text => typeof text === 'string' && text.trim().length > 0 && !/^[\x00-\x7F]+$/.test(text.trim()));
      if (zhFallback) mergedDescriptionI18n['zh-CN'] = zhFallback.trim();
    }
    const selectedVersion = official && hasOfficialSource ? catalogEntry?.selected_version : undefined;
    const currentness = projectPackageCurrentness(pkg.package_id, pkg.version, selectedVersion ?? undefined);
    const hasUserFacingExtensionSurface = Boolean(
      pkg.manifest.identity.home_shortcuts?.length
      || pkg.manifest.ui?.mcp_apps?.length
      || pkg.manifest.ui?.declarative?.views?.length
      || pkg.manifest.ui?.dsh_client
      || pkg.manifest.provides?.contribution_handler
      || pkg.manifest.provides?.cli_extensions?.length
      || pkg.manifest.provides?.cli_bin?.length
      || pkg.manifest.provides?.mcp_servers?.length,
    );
    const dependency = catalogEntry
      ? catalogEntry.catalog_scope === 'dependency'
      : pkg.intent === 'extension' && !hasUserFacingExtensionSurface;
    const dependencyChecks = (pkg.manifest.dependencies?.packages ?? []).map(requirement => {
      const required = requirement.optional !== true && requirement.presence !== 'optional';
      const provider = installedById.get(requirement.id);
      const providerActive = Boolean(provider?.enabled && (prefs.enabled.get(requirement.id) ?? true));
      if (!provider) {
        return {
          package_id: requirement.id,
          required,
          present: false,
          callable: false,
          status: required ? 'missing' : 'optional_missing',
          reasons: ['not_installed'],
        };
      }
      if (!providerActive) {
        return {
          package_id: requirement.id,
          required,
          present: true,
          callable: false,
          status: required ? 'missing' : 'disabled',
          reasons: ['disabled'],
        };
      }
      try {
        assertRequiredPackageDependency(
          pkg.package_id,
          { ...requirement, optional: undefined, presence: 'required' },
          provider.manifest,
        );
        return {
          package_id: requirement.id,
          required,
          present: true,
          callable: true,
          status: 'ready',
          reasons: [] as string[],
        };
      } catch (err) {
        return {
          package_id: requirement.id,
          required,
          present: true,
          callable: false,
          status: required ? 'missing' : 'incompatible',
          reasons: [err instanceof Error ? err.message : 'dependency_mismatch'],
        };
      }
    });
    const missingDependencies = (pkg.manifest.dependencies?.packages ?? []).flatMap(requirement => {
      const provider = installedById.get(requirement.id);
      try {
        assertRequiredPackageDependency(pkg.package_id, requirement, provider?.enabled ? provider.manifest : null);
        return [];
      } catch {
        return [requirement.id];
      }
    });
    const requiredByPackageIds = requiredByMap.get(pkg.package_id) ?? [];
    const files = enabled && presentOnDisk;
    const carrierSyncRequired = shouldSyncToCodex(pkg.manifest) || shouldSyncToAgy(pkg.manifest);
    const callable = files && missingDependencies.length === 0 && Boolean(
      pkg.manifest.provides?.contribution_handler || pkg.manifest.provides?.cli_extensions?.length
      || pkg.manifest.provides?.cli_bin?.length
      || pkg.manifest.provides?.mcp_servers?.length
      || pkg.manifest.ui?.mcp_apps?.length || pkg.manifest.ui?.dsh_client
      || ((pkg.carrier_synced || !carrierSyncRequired)
        && (pkg.manifest.provides?.skills?.length || pkg.origin === 'external')),
    );
    // Host clients consume the first visible Agent route for each Package.
    const presetSkill = resolvedShortcuts.find(({ skill, visible }) => visible && skill)?.skill;
    const codexVisible = pkg.intent === 'agent' && presetSkill !== undefined && presetSkill.exposure !== 'opt_in';
    const presetReady = codexVisible && callable;
    const skills = pkg.manifest.provides?.skills ?? [];
    const homeShortcutPreferences = home.flatMap(shortcut => {
      const preference = prefs.shortcuts.get(pkg.package_id)?.get(shortcut.shortcut_id);
      return preference ? [{ shortcut_id: shortcut.shortcut_id, ...preference }] : [];
    });
    if (currentness.update) availableActions.push(currentness.update);
    const repairAction = managed ? rowAction(repair, 'repair', { package_id: pkg.package_id }) : undefined;
    if (repairAction) availableActions.push(repairAction);
    const projectedSupplemental = (pkg.manifest.distribution?.supplemental_profiles ?? []).map(profile => {
      const receiptState = readSupplementalProfileReceipt(pkg, profile.id, stateDir);
      const canExecute = Boolean(profile.handler) && files;
      return {
        profile_id: profile.id,
        label_i18n: profile.label,
        ...(profile.summary ? { summary_i18n: profile.summary } : {}),
        oci: profile.oci,
        ...(profile.approximate_download_bytes ? { approximate_download_bytes: profile.approximate_download_bytes } : {}),
        ...(profile.approximate_unpacked_bytes ? { approximate_unpacked_bytes: profile.approximate_unpacked_bytes } : {}),
        handler_available: Boolean(profile.handler),
        installed: receiptState.installed,
        status: receiptState.installed ? 'installed' : 'not_installed',
        ...(receiptState.installed && receiptState.installed_bytes ? { installed_bytes: receiptState.installed_bytes } : {}),
        ...(receiptState.installed && receiptState.file_count ? { file_count: receiptState.file_count } : {}),
        ...(receiptState.installed && receiptState.updated_at ? { updated_at: receiptState.updated_at } : {}),
        can_install: canExecute && !receiptState.installed,
        can_uninstall: canExecute && receiptState.installed,
      };
    });
    for (const sup of projectedSupplemental) {
      if (sup.can_install) {
        availableActions.push(rowAction(supplementalInstall, 'install_supplemental', {
          package_id: pkg.package_id,
          profile_id: sup.profile_id,
        }));
      } else if (sup.can_uninstall) {
        availableActions.push(rowAction(supplementalUninstall, 'uninstall_supplemental', {
          package_id: pkg.package_id,
          profile_id: sup.profile_id,
        }));
      }
    }
    const supplementalInstalledBytes = projectedSupplemental.reduce(
      (sum, sup) => sum + (sup.installed ? (sup.installed_bytes ?? 0) : 0),
      0,
    );
    const iconDataUrl = files ? readSafePackageIconDataUrl(pkg) : undefined;
    const publishedAt = catalogEntry?.published_at || pkg.updated_at || pkg.installed_at || undefined;
    const unpackedBytes = measureInstalledDirectoryBytesCached(pkg) ?? catalogEntry?.unpacked_bytes;
    return {
      package_id: pkg.package_id,
      display_name: mergedDisplayNameI18n['en-US'] ?? identity.name['en-US'] ?? pkg.package_id,
      display_name_i18n: mergedDisplayNameI18n,
      description: mergedDescriptionI18n['en-US'] ?? rawDescription['en-US'],
      description_i18n: mergedDescriptionI18n,
      session_routing_summary_i18n: identity.routing_summary,
      ...(identity.default_prompts?.length ? { default_prompts: identity.default_prompts } : {}),
      publisher: identity.publisher,
      installed: true,
      installed_version: pkg.version,
      ...(selectedVersion && { selected_version: selectedVersion }),
      ...(publishedAt && { published_at: publishedAt }),
      ...(pkg.installed_at && { installed_at: pkg.installed_at }),
      ...(pkg.updated_at && { updated_at: pkg.updated_at }),
      ...(catalogEntry?.download_bytes && { download_bytes: catalogEntry.download_bytes }),
      ...(unpackedBytes && { unpacked_bytes: unpackedBytes }),
      activated: pkg.enabled,
      app_enabled: appEnabled,
      install_state: 'installed',
      catalog_scope: dependency ? 'dependency' : 'software',
      // Pack records install origin, not publisher identity. In particular,
      // installing an arbitrary tarball does not establish official status.
      catalog_origin: official ? 'opl' : pkg.origin === 'external' ? 'external' : 'unknown',
      origin_basis: 'owner_projection',
      catalog_source: { manager: pkg.origin === 'external' ? 'codex_plugin_manager' : 'opl_framework', delivery: 'local' },
      software_type: pkg.intent === 'app' ? 'application' : pkg.intent,
      package_role: pkg.intent === 'agent' ? 'standard_agent' : pkg.intent,
      source_kind: pkg.install_mode,
      distribution_channel: pkg.install_mode === 'dev_link' ? 'development' : 'release',
      presence: { present: true, callable },
      ...currentness,
      ...(repairAction && { repair: repairAction }),
      management_scope: catalogEntry?.management_scope ?? (pkg.origin === 'external' ? 'codex_plugin_manager' : 'opl_packages'),
      deployment_target: catalogEntry?.deployment_target ?? 'local',
      dependency_readiness: {
        status: missingDependencies.length ? 'missing' : 'ready',
        missing_package_ids: missingDependencies,
        ...(dependencyChecks.length ? { checks: dependencyChecks } : {}),
      },
      ...(requiredByPackageIds.length ? { required_by_package_ids: requiredByPackageIds } : {}),
      ...(projectedSupplemental.length ? { supplemental_profiles: projectedSupplemental } : {}),
      ...(supplementalInstalledBytes > 0 ? { supplemental_installed_bytes: supplementalInstalledBytes } : {}),
      package_access: catalog.entries.get(pkg.package_id)?.package_access ?? {
        visibility: 'public', status: 'unknown', discover_allowed: true, download_allowed: false,
      },
      ...((identity.icon || catalogEntry?.icon_ref) && { icon_ref: identity.icon ?? catalogEntry?.icon_ref }),
      ...(iconDataUrl && { icon_data_url: iconDataUrl }),
      readiness: enabled
        ? { status: 'installed', ...(presetReady && { launch_allowed: true, operational_ready: true }) }
        : { status: 'disabled', launch_allowed: false },
      ...(pkg.intent === 'agent' && {
        codex_visible: codexVisible,
        capability_metadata: {
          required_skill_ids: skills.filter(skill => skill.exposure !== 'opt_in').map(skill => skill.id),
          optional_skill_refs: skills.filter(skill => skill.exposure === 'opt_in').map(skill => skill.id),
        },
      }),
      codex_surface_state: pkg.origin !== 'external' && !shouldSyncToCodex(pkg.manifest)
        ? 'not_applicable'
        : pkg.carrier_synced
          ? 'synced'
          : 'not_synced',
      carrier_sync_state: pkg.origin !== 'external' && !carrierSyncRequired
        ? 'not_applicable'
        : pkg.carrier_synced
          ? 'synced'
          : 'not_synced',
      home_shortcuts: home,
      home_shortcut_preferences: homeShortcutPreferences,
      ...(miniApp ? { miniapp_entry: miniApp } : {}),
      available_actions: availableActions,
    };
  });
  const missing = projectCatalogEntries(catalog, new Set(entries.map(entry => entry.package_id)));
  return {
    surface_kind: 'opl_app_agent_packages_projection',
    directory: {
      entries: [...entries, ...missing],
      entry_count: entries.length + missing.length,
      installed_package_count: installed.length,
      source_catalog_status: catalog.status,
    },
    status_index: {
      installed_package_count: installed.length,
      packages: Object.fromEntries(entries.map(entry => [entry.package_id, {
        package_id: entry.package_id,
        installed: true,
        enabled: entry.activated,
        home_shortcut_preferences: entry.home_shortcut_preferences,
      }])),
    },
  };
}
