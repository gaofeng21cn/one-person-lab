import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import type { InstalledPackageRecord, OplPackageManifestV2 } from '@opl/pack';
import { projectPackageDirectory } from '../src/state/package-projection.ts';

const CATALOG = {
  status: 'ready' as const,
  entries: new Map<string, any>(),
  repositories: new Map<string, string>(),
};

interface ManifestOptions {
  readonly intent?: 'agent' | 'app' | 'extension';
  readonly skillId?: string;
  readonly pluginName?: string;
  readonly shortcutRef?: string;
  readonly shortcut?: boolean;
  readonly declareStages?: boolean;
  readonly stagesRef?: string;
  readonly declareSkills?: boolean;
  readonly skillsPath?: string;
  readonly dependencyIds?: string[];
  readonly syncEnabled?: boolean;
}

function manifestFor(id: string, options: ManifestOptions = {}): OplPackageManifestV2 {
  const intent = options.intent ?? 'agent';
  const skillId = options.skillId ?? id;
  const identity: Record<string, unknown> = {
    id,
    version: '1.0.0',
    intent,
    name: { 'en-US': id, 'zh-CN': id },
    summary: { 'en-US': id, 'zh-CN': id },
    publisher: 'test-publisher',
  };
  const provides: Record<string, unknown> = {};
  if (options.declareStages !== false) {
    provides.agent = { stages_ref: options.stagesRef ?? './agent/stages/manifest.json' };
  }
  if (options.declareSkills !== false) {
    provides.skills = [{ id: skillId, path: options.skillsPath ?? `./skills/${skillId}`, exposure: 'default' }];
  }
  if (options.shortcut ?? (intent === 'agent' || Boolean(options.pluginName))) {
    identity.home_shortcuts = [{
      id: `open_${id.replace(/-/g, '_')}`,
      label: { 'en-US': 'Open', 'zh-CN': '打开' },
      default_visible: true,
      target: { kind: 'agent', ref: options.shortcutRef ?? id },
    }];
  }
  const manifest: Record<string, unknown> = { schema_version: 'opl.package.v2', identity, provides };
  const codexHint: Record<string, unknown> = {};
  if (options.pluginName) codexHint.plugin_name = options.pluginName;
  if (options.syncEnabled !== undefined) codexHint.sync_enabled = options.syncEnabled;
  if (Object.keys(codexHint).length) manifest.host_hints = { codex: codexHint };
  if (options.dependencyIds?.length) {
    manifest.dependencies = { packages: options.dependencyIds.map(dep => ({ id: dep })) };
  }
  return manifest as unknown as OplPackageManifestV2;
}

function recordFor(input: {
  readonly id: string;
  readonly installPath: string;
  readonly manifest: OplPackageManifestV2;
  readonly enabled?: boolean;
  readonly carrierSynced?: boolean;
}): InstalledPackageRecord {
  return {
    package_id: input.id,
    version: '1.0.0',
    intent: input.manifest.identity.intent,
    origin: 'opl',
    install_mode: 'release',
    install_path: input.installPath,
    content_digest: 'sha256:' + '0'.repeat(64),
    manifest: input.manifest,
    manifest_json: JSON.stringify(input.manifest),
    enabled: input.enabled ?? true,
    carrier_synced: input.carrierSynced ?? true,
    codex_synced: input.carrierSynced ?? true,
    installed_at: '',
    updated_at: '',
  };
}

interface PackageFilesOptions {
  readonly skillId?: string;
  readonly stagesBody?: string;
  readonly omitStages?: boolean;
  readonly omitSkills?: boolean;
}

async function writePackageFiles(root: string, id: string, options: PackageFilesOptions = {}) {
  const installPath = path.join(root, 'packages', id);
  await mkdir(installPath, { recursive: true });
  if (!options.omitStages) {
    await mkdir(path.join(installPath, 'agent', 'stages'), { recursive: true });
    const body = options.stagesBody ?? JSON.stringify({
      stages: [
        { stage_id: 'plan', executor: 'codex_cli', role: 'producer' },
        { stage_id: 'review', role: 'reviewer' },
      ],
    });
    await writeFile(path.join(installPath, 'agent', 'stages', 'manifest.json'), body);
  }
  if (!options.omitSkills) {
    const skillId = options.skillId ?? id;
    await mkdir(path.join(installPath, 'skills', skillId), { recursive: true });
    await writeFile(path.join(installPath, 'skills', skillId, 'SKILL.md'), '# skill\n');
  }
  return installPath;
}

function prefsFixture(input: {
  readonly enabled?: Map<string, boolean>;
  readonly shortcuts?: Map<string, Map<string, { visible: boolean | null; sort_order: number | null }>>;
} = {}) {
  return { enabled: input.enabled ?? new Map<string, boolean>(), shortcuts: input.shortcuts ?? new Map() };
}

function project(records: InstalledPackageRecord[], preferences = prefsFixture(), catalog: any = CATALOG) {
  return projectPackageDirectory(records, preferences, catalog, { getInstallSource: () => null });
}

function entryOf(projection: ReturnType<typeof project>, id: string) {
  const entry = projection.directory.entries.find(row => (row as { package_id?: string }).package_id === id);
  assert.ok(entry, `missing projected entry ${id}`);
  return entry as Record<string, any>;
}

test('a complete standard Agent projects real launch readiness, Codex visibility, and skill metadata', async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), 'opl-agent-ready-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const installPath = await writePackageFiles(root, 'ready-agent');
  const record = recordFor({ id: 'ready-agent', installPath, manifest: manifestFor('ready-agent') });

  const projection = project([record]);
  const entry = entryOf(projection, 'ready-agent');

  assert.equal(entry.package_role, 'standard_agent');
  assert.equal(entry.activated, true);
  assert.equal(entry.codex_visible, true);
  assert.deepEqual(entry.readiness, {
    status: 'installed',
    launch_allowed: true,
    operational_ready: true,
    reason: null,
  });
  assert.deepEqual(entry.presence, { present: true, callable: true });
  assert.deepEqual(entry.capability_metadata.required_skill_ids, ['ready-agent']);
  assert.equal(entry.codex_surface_state, 'synced');
  // The Framework projection stays on the package install root; no invented
  // codex carrier path is exposed to consumers (see the WP3c interface section).
  assert.equal(entry.configured_carrier, undefined);
  assert.equal(entry.install_path, undefined);
  assert.equal(entry.home_shortcuts[0].route.route_kind, 'agent_package_shortcut');
  assert.equal(entry.home_shortcuts[0].route.executor, 'codex_cli');
  assert.equal(entry.home_shortcuts[0].route.codex_visible_entry, 'ready-agent:ready-agent');
  const status = projection.status_index.packages['ready-agent'];
  assert.equal(status.launch_state, 'ready');
  assert.equal(status.launch_allowed, true);
  assert.equal(status.operational_ready, true);
  assert.equal(status.reason, null);
});

test('a standard Agent whose whole install root is gone reports package_files_unavailable', async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), 'opl-agent-missing-root-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const record = recordFor({
    id: 'missing-root-agent',
    installPath: path.join(root, 'packages', 'missing-root-agent'),
    manifest: manifestFor('missing-root-agent'),
  });

  const entry = entryOf(project([record]), 'missing-root-agent');
  assert.equal(entry.readiness.operational_ready, false);
  assert.equal(entry.readiness.launch_allowed, false);
  assert.equal(entry.readiness.reason, 'package_files_unavailable');
  assert.equal(entry.codex_visible, true);
  assert.equal(entry.readiness.status, 'installed');
});

test('a disabled Agent is not visible and not launchable even when every file exists', async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), 'opl-agent-disabled-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const installPath = await writePackageFiles(root, 'disabled-agent');
  const record = recordFor({
    id: 'disabled-agent', installPath, manifest: manifestFor('disabled-agent'), enabled: false,
  });

  const entry = entryOf(project([record]), 'disabled-agent');
  assert.equal(entry.codex_visible, false);
  assert.equal(entry.home_shortcuts[0].route, undefined);
  assert.deepEqual(entry.readiness, {
    status: 'disabled',
    launch_allowed: false,
    operational_ready: false,
    reason: 'package_disabled',
  });

  const appDisabled = entryOf(
    project([{ ...record, enabled: true }], prefsFixture({ enabled: new Map([['disabled-agent', false]]) })),
    'disabled-agent',
  );
  assert.equal(appDisabled.codex_visible, false);
  assert.equal(appDisabled.readiness.reason, 'package_disabled');
  assert.equal(appDisabled.readiness.operational_ready, false);
});

test('a missing required dependency blocks readiness and keeps the missing package id', async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), 'opl-agent-deps-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const installPath = await writePackageFiles(root, 'needs-dependency');
  const record = recordFor({
    id: 'needs-dependency',
    installPath,
    manifest: manifestFor('needs-dependency', { dependencyIds: ['shared-skills'] }),
  });

  const entry = entryOf(project([record]), 'needs-dependency');
  assert.equal(entry.codex_visible, true);
  assert.equal(entry.readiness.operational_ready, false);
  assert.equal(entry.readiness.launch_allowed, false);
  assert.equal(entry.readiness.reason, 'dependency_missing');
  assert.deepEqual(entry.dependency_readiness, { status: 'missing', missing_package_ids: ['shared-skills'] });

  const providerRecord = recordFor({
    id: 'shared-skills',
    installPath: await writePackageFiles(root, 'shared-skills'),
    manifest: manifestFor('shared-skills', { intent: 'extension', declareStages: false }),
    enabled: true,
  });
  const satisfied = entryOf(project([record, providerRecord]), 'needs-dependency');
  assert.equal(satisfied.readiness.reason, null);
  const disabledProvider = entryOf(project([record, { ...providerRecord, enabled: false }]), 'needs-dependency');
  assert.equal(disabledProvider.readiness.reason, 'dependency_missing');
});

test('a standard Agent without a declared or readable stage manifest is not ready', async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), 'opl-agent-stages-'));
  t.after(() => rm(root, { recursive: true, force: true }));

  const noStagesPath = await writePackageFiles(root, 'no-stages', { omitStages: true });
  const noStages = recordFor({
    id: 'no-stages', installPath: noStagesPath, manifest: manifestFor('no-stages', { declareStages: false }),
  });
  const missingEntry = entryOf(project([noStages]), 'no-stages');
  assert.equal(missingEntry.codex_visible, true);
  assert.equal(missingEntry.readiness.reason, 'agent_stages_ref_missing');
  assert.equal(missingEntry.readiness.operational_ready, false);

  const missingFilePath = path.join(root, 'packages', 'missing-stage-file');
  await mkdir(missingFilePath, { recursive: true });
  await mkdir(path.join(missingFilePath, 'skills', 'missing-stage-file'), { recursive: true });
  await writeFile(path.join(missingFilePath, 'skills', 'missing-stage-file', 'SKILL.md'), '# skill\n');
  const missingFile = recordFor({
    id: 'missing-stage-file', installPath: missingFilePath, manifest: manifestFor('missing-stage-file'),
  });
  assert.equal(entryOf(project([missingFile]), 'missing-stage-file').readiness.reason, 'agent_stages_unreadable');

  const malformedPath = await writePackageFiles(root, 'malformed-stages', { stagesBody: '{not-json' });
  const malformed = recordFor({
    id: 'malformed-stages', installPath: malformedPath, manifest: manifestFor('malformed-stages'),
  });
  assert.equal(entryOf(project([malformed]), 'malformed-stages').readiness.reason, 'agent_stages_malformed');

  const emptyPath = await writePackageFiles(root, 'empty-stages', { stagesBody: JSON.stringify({ stages: [] }) });
  const empty = recordFor({ id: 'empty-stages', installPath: emptyPath, manifest: manifestFor('empty-stages') });
  assert.equal(entryOf(project([empty]), 'empty-stages').readiness.reason, 'agent_stages_empty');

  const idlessPath = await writePackageFiles(root, 'idless-stages', {
    stagesBody: JSON.stringify({ stages: [{ role: 'producer' }] }),
  });
  const idless = recordFor({ id: 'idless-stages', installPath: idlessPath, manifest: manifestFor('idless-stages') });
  assert.equal(entryOf(project([idless]), 'idless-stages').readiness.reason, 'agent_stages_empty');
});

test('a stage reference that escapes the installed package is rejected as unsafe', async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), 'opl-agent-escape-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await writeFile(path.join(root, 'outside-stages.json'), JSON.stringify({ stages: [{ stage_id: 'outside' }] }));
  const installPath = await writePackageFiles(root, 'escaping-agent', { omitStages: true });
  const escapeRecord = recordFor({
    id: 'escaping-agent',
    installPath,
    manifest: manifestFor('escaping-agent', { stagesRef: '../../outside-stages.json' }),
  });
  assert.equal(entryOf(project([escapeRecord]), 'escaping-agent').readiness.reason, 'agent_stages_path_unsafe');

  const symlinkPath = await writePackageFiles(root, 'symlink-agent');
  await rm(path.join(symlinkPath, 'agent', 'stages', 'manifest.json'));
  await symlink(
    path.join(root, 'outside-stages.json'),
    path.join(symlinkPath, 'agent', 'stages', 'manifest.json'),
  );
  const symlinkRecord = recordFor({
    id: 'symlink-agent', installPath: symlinkPath, manifest: manifestFor('symlink-agent'),
  });
  assert.equal(entryOf(project([symlinkRecord]), 'symlink-agent').readiness.reason, 'agent_stages_path_unsafe');
});

test('an unsynced carrier blocks readiness, Codex visibility, and the shortcut route without substituting presence.callable', async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), 'opl-agent-carrier-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const installPath = await writePackageFiles(root, 'unsynced-agent');
  const manifest = manifestFor('unsynced-agent') as unknown as Record<string, unknown>;
  // A UI surface keeps presence.callable true while the Codex carrier is absent.
  manifest.ui = { mcp_apps: [{ resource_uri: 'ui://unsynced-agent/view' }] };
  const record = recordFor({
    id: 'unsynced-agent',
    installPath,
    manifest: manifest as unknown as OplPackageManifestV2,
    carrierSynced: false,
  });

  const entry = entryOf(project([record]), 'unsynced-agent');
  assert.equal(entry.presence.callable, true);
  assert.equal(entry.codex_visible, false);
  assert.equal(entry.home_shortcuts[0].route, undefined);
  assert.equal(entry.readiness.reason, 'carrier_not_synced');
  assert.equal(entry.readiness.operational_ready, false);
  assert.equal(entry.codex_surface_state, 'not_synced');
  assert.equal(entry.configured_carrier, undefined);
});

test('an installed skill path that is missing or escapes the package fails package file verification', async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), 'opl-agent-skills-'));
  t.after(() => rm(root, { recursive: true, force: true }));

  const missingSkillPath = await writePackageFiles(root, 'missing-skill', { omitSkills: true });
  const missingSkill = recordFor({
    id: 'missing-skill',
    installPath: missingSkillPath,
    manifest: manifestFor('missing-skill', { skillId: 'missing-skill' }),
  });
  assert.equal(entryOf(project([missingSkill]), 'missing-skill').readiness.reason, 'package_files_unavailable');

  const escapeSkillPath = await writePackageFiles(root, 'escape-skill');
  const escapeSkill = recordFor({
    id: 'escape-skill',
    installPath: escapeSkillPath,
    manifest: manifestFor('escape-skill', { skillsPath: '../../outside-skill' }),
  });
  assert.equal(entryOf(project([escapeSkill]), 'escape-skill').readiness.reason, 'package_files_unavailable');
});

test('an extension is never projected as a standard Agent and does not need Agent stages', async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), 'opl-extension-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const installPath = await writePackageFiles(root, 'practice-extension', {
    omitStages: true,
    skillId: 'practice-extension',
  });
  const record = recordFor({
    id: 'practice-extension',
    installPath,
    manifest: manifestFor('practice-extension', {
      intent: 'extension',
      declareStages: false,
      skillId: 'practice-extension',
      syncEnabled: false,
    }),
    carrierSynced: false,
  });

  const entry = entryOf(project([record]), 'practice-extension');
  assert.equal(entry.package_role, 'extension');
  assert.notEqual(entry.package_role, 'standard_agent');
  assert.equal(entry.codex_visible, false);
  assert.equal(entry.presence.callable, false);
  assert.equal(entry.readiness.reason, 'package_surface_unavailable');
  assert.equal(entry.readiness.operational_ready, false);
});

test('an OPL package with no Codex surface and no callable surface stays not ready', async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), 'opl-app-package-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const installPath = path.join(root, 'packages', 'plain-app');
  await mkdir(installPath, { recursive: true });
  const manifest = manifestFor('plain-app', {
    intent: 'app', declareStages: false, declareSkills: false,
  });
  const record = recordFor({ id: 'plain-app', installPath, manifest, carrierSynced: false });

  const entry = entryOf(project([record]), 'plain-app');
  assert.equal(entry.package_role, 'app');
  assert.equal(entry.codex_visible, false);
  assert.equal(entry.presence.callable, false);
  assert.equal(entry.readiness.operational_ready, false);
  assert.equal(entry.readiness.reason, 'package_surface_unavailable');
  assert.equal(entry.capability_metadata, undefined);
  assert.equal(entry.configured_carrier, undefined);
});

test('an enabled Agent without a visible shortcut is operational but not Codex-visible', async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), 'opl-agent-no-shortcut-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const installPath = await writePackageFiles(root, 'no-shortcut-agent');
  const record = recordFor({
    id: 'no-shortcut-agent',
    installPath,
    manifest: manifestFor('no-shortcut-agent', { shortcut: false }),
  });

  const entry = entryOf(project([record]), 'no-shortcut-agent');
  assert.equal(entry.home_shortcuts.length, 0);
  assert.equal(entry.codex_visible, false);
  assert.equal(entry.readiness.operational_ready, true);
});

test('package names and skill ids may differ; the shortcut resolves the unique default skill', async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), 'opl-agent-alias-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const installPath = await writePackageFiles(root, 'oma', { skillId: 'opl-meta-agent' });
  const record = recordFor({
    id: 'oma',
    installPath,
    manifest: manifestFor('oma', {
      skillId: 'opl-meta-agent',
      pluginName: 'opl-meta-agent',
      shortcutRef: 'oma',
    }),
  });

  const entry = entryOf(project([record]), 'oma');
  assert.equal(entry.codex_visible, true);
  assert.deepEqual(entry.capability_metadata.required_skill_ids, ['opl-meta-agent']);
  assert.equal(entry.home_shortcuts[0].route.codex_visible_entry, 'opl-meta-agent:opl-meta-agent');
});

test('user shortcut preferences are projected into the status index for consumer visibility gates', async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), 'opl-agent-prefs-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const installPath = await writePackageFiles(root, 'pref-agent');
  const record = recordFor({ id: 'pref-agent', installPath, manifest: manifestFor('pref-agent') });
  const shortcutId = 'open_pref_agent';

  const projection = project([record], prefsFixture({
    shortcuts: new Map([['pref-agent', new Map([[shortcutId, { visible: false, sort_order: 4 }]])]]),
  }));
  const entry = entryOf(projection, 'pref-agent');
  assert.deepEqual(entry.home_shortcut_preferences, [{ shortcut_id: shortcutId, visible: false, sort_order: 4 }]);
  assert.deepEqual(projection.status_index.packages['pref-agent'].home_shortcut_preferences,
    [{ shortcut_id: shortcutId, visible: false, sort_order: 4 }]);
});

test('catalog candidates that are not installed never receive readiness or Codex visibility', async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), 'opl-catalog-only-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const catalog = {
    status: 'ready' as const,
    repositories: new Map<string, string>(),
    entries: new Map([['catalog-only', {
      package_id: 'catalog-only',
      display_name: 'Catalog Only',
      display_name_i18n: { 'en-US': 'Catalog Only', 'zh-CN': 'Catalog Only' },
      description: '',
      description_i18n: {},
      installed: false,
      package_role: 'standard_agent',
      package_access: { visibility: 'public', status: 'unknown', discover_allowed: true, download_allowed: false },
      catalog_scope: 'software',
    }]]),
  };
  const projection = project([], prefsFixture(), catalog);
  const entry = entryOf(projection, 'catalog-only');
  assert.equal(entry.installed, false);
  assert.equal(entry.readiness, undefined);
  assert.equal(entry.codex_visible, undefined);
});
