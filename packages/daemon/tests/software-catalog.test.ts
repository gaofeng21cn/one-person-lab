import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { readPackageManifestFromDir, type InstalledPackageRecord, type PackStore } from '@opl/pack';
import { projectPackageDirectory } from '../src/state/package-projection.ts';
import { projectAgyRuntime, projectCodexRuntime, projectRuntimeDependencies } from '../src/state/settings-projection.ts';
import { writeMinimalV2Package } from './helpers/sandbox.ts';
import {
  OfficialSoftwareCatalog,
  applyAuthorizedPrivatePackageOverlay,
  isOfficialCatalogPackage,
  projectCatalogEntries,
} from '../src/state/package-catalog.ts';

function catalogEntry(id: string, restricted = false) {
  return {
    package_id: id, software_type: 'agent', version: '1.2.3', visibility: restricted ? 'authorized_only' : 'public',
    manifest: {
      package_id: id, source_repo: 'https://github.com/gaofeng21cn/' + id + '.git', display_name: id,
      presentation: { description_i18n: { 'zh-CN': 'internal description' } },
      codex_surface: { configured_codex_plugin_carrier: { publication_ref: 'ghcr.io/gaofeng21cn/one-person-lab-packages/' + id + ':stable' } },
    },
  };
}
const published = catalogEntry('published');
const v2Published = {
  ...catalogEntry('v2-published'),
  manifest: {
    ...catalogEntry('v2-published').manifest,
    v2_release: {
      version: '1.2.4', source_commit: 'a'.repeat(40),
      payload_manifest_ref: 'payloads/v2-published-1.2.4.json', payload_sha256: 'sha256:' + 'b'.repeat(64),
    },
  },
};
const guarded = catalogEntry('guarded', true);
const privateUnlisted = catalogEntry('unlisted', true);
const index = {
  schema_version: 'opl_software_catalog_index.v1', catalog_id: 'public-registry:opl',
  packages: [published, v2Published, {
    ...guarded, public_summary: { owner_source_repo: guarded.manifest.source_repo, display_name: 'Allowed summary',
      description_i18n: { 'en-US': 'Public information' } },
  }, privateUnlisted, {
    ...catalogEntry('mismatch', true), public_summary: { owner_source_repo: 'https://github.com/other/other', display_name: 'Wrong owner' },
  }],
};

test('fast reads share a single pending catalog and expose only discoverable rows plus owner-backed installs', async () => {
  const response = Promise.withResolvers<Response>();
  const changed = Promise.withResolvers<void>();
  let requests = 0;
  const catalog = new OfficialSoftwareCatalog(changed.resolve, {
    runtimeRoot: null, fetchImpl: async () => { requests++; return response.promise; },
  });
  assert.equal(catalog.read().status, 'loading');
  assert.equal(catalog.read().entries.size, 0);
  assert.equal(requests, 0);
  await Promise.resolve();
  assert.equal(requests, 1);
  response.resolve(Response.json(index));
  await changed.promise;
  const snapshot = catalog.read();
  assert.equal(snapshot.status, 'ready');
  assert.deepEqual([...snapshot.entries.keys()], ['published', 'v2-published', 'guarded']);
  const open = snapshot.entries.get('published')!;
  assert.equal(open.installed, false);
  assert.equal(open.selected_version, '1.2.3');
  assert.equal(snapshot.entries.get('v2-published')?.selected_version, '1.2.4');
  assert.equal(open.recommended_action_ref?.action_id, 'agent_package_install');
  assert.deepEqual(open.recommended_action_ref?.payload, { package_id: 'published' });
  assert.ok(isOfficialCatalogPackage(snapshot, 'published', 'https://github.com/gaofeng21cn/published'));
  assert.ok(!isOfficialCatalogPackage(snapshot, 'published', 'https://github.com/another/published'));
  const freshRows = projectCatalogEntries(snapshot, new Set(['published', 'v2-published']));
  assert.deepEqual(freshRows.map(row => row.display_name), ['Allowed summary']);
  assert.equal(freshRows[0]?.description, 'Public information');
  assert.deepEqual(freshRows[0]?.available_actions, []);
  assert.equal(freshRows[0]?.selected_version, undefined);
  assert.ok(!JSON.stringify(freshRows).includes('internal description'));
  assert.equal(requests, 1);
});

test('installed official releases keep their selected catalog version after the rows are combined', async () => {
  const ready = Promise.withResolvers<void>();
  const catalog = new OfficialSoftwareCatalog(ready.resolve, { runtimeRoot: null, fetchImpl: async () => Response.json(index) });
  catalog.read();
  await ready.promise;
  const installed = (id: string, repository: string): InstalledPackageRecord => {
    const version = '1.0.0';
    const label = { 'en-US': id, 'zh-CN': id };
    const identity = { id, repository, version, intent: 'agent' as const, name: label, summary: label, publisher: 'OPL' };
    const manifest = { schema_version: 'opl.package.v2' as const, identity };
    return {
      package_id: id, version, intent: 'agent', origin: 'opl', install_mode: 'release', install_path: '/example/' + id,
      content_digest: 'sha256:' + 'c'.repeat(64), manifest, manifest_json: JSON.stringify(manifest),
      enabled: true, carrier_synced: false, codex_synced: false, installed_at: '', updated_at: '',
    };
  };
  const records = [
    installed('v2-published', v2Published.manifest.source_repo),
    installed('guarded', guarded.manifest.source_repo),
    installed('published', 'https://github.com/other/published'),
  ];
  const rowFor = (
    records: InstalledPackageRecord[], id: string,
    getInstallSource: PackStore['getInstallSource'] = package_id => package_id === 'published' ? null : ({ kind: 'official', package_id }),
  ) => {
    const { directory } = projectPackageDirectory(records, { enabled: new Map(), shortcuts: new Map() }, catalog.read(), { getInstallSource });
    return directory.entries.find(entry => entry.package_id === id);
  };
  const official = rowFor(records, 'v2-published');
  assert.equal(official && 'installed_version' in official && official.installed_version, '1.0.0');
  assert.equal(official?.selected_version, '1.2.4');
  assert.equal(official?.package_currentness, 'update_available');
  assert.ok(official?.available_actions.some(action => action.action_id === 'agent_package_update'));
  assert.ok(official?.available_actions.some(action => action.action_id === 'agent_package_repair'));
  assert.deepEqual(official?.presence, { present: true, callable: false });
  assert.equal(rowFor(records, 'v2-published', () => ({ kind: 'local_dir', path: '/local' }))?.selected_version, undefined);
  assert.equal(rowFor(records, 'guarded')?.selected_version, undefined);
  assert.equal(rowFor(records, 'published')?.selected_version, undefined);
  assert.equal(rowFor([{ ...records[0]!, origin: 'external' }], 'v2-published')?.selected_version, undefined);
  assert.equal(rowFor([{ ...records[0]!, install_mode: 'dev_link' }], 'v2-published')?.selected_version, undefined);
});

test('dev-linked Packages without carrier sync remain callable through local skills and MCP servers', async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), 'opl-callable-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const catalog = {
    status: 'ready' as const,
    entries: new Map(),
    repositories: new Map(),
  };
  const devLinked = (id: string, extraManifest: Record<string, unknown>) => {
    const installPath = writeMinimalV2Package(path.join(root, id), {
      id,
      intent: extraManifest.provides && 'mcp_servers' in (extraManifest.provides as object) ? 'app' : 'agent',
      extraManifest,
    });
    const { manifest } = readPackageManifestFromDir(installPath);
    return {
      package_id: id,
      version: manifest.identity.version,
      intent: manifest.identity.intent,
      origin: 'local_dev',
      install_mode: 'dev_link',
      install_path: installPath,
      content_digest: 'sha256:' + 'd'.repeat(64),
      manifest,
      manifest_json: JSON.stringify(manifest),
      enabled: true,
      carrier_synced: false,
      codex_synced: false,
      installed_at: '',
      updated_at: '',
    } satisfies InstalledPackageRecord;
  };
  const records = [
    devLinked('local-skills', {
      host_hints: { codex: { sync_enabled: false } },
    }),
    devLinked('local-mcp', {
      host_hints: { codex: { sync_enabled: false } },
      provides: {
        mcp_servers: [{ id: 'local', transport: 'stdio', command: 'node', args: ['-e', ''] }],
      },
    }),
  ];
  const { directory } = projectPackageDirectory(
    records,
    { enabled: new Map(), shortcuts: new Map() },
    catalog,
    { getInstallSource: () => null },
  );
  for (const packageId of ['local-skills', 'local-mcp']) {
    assert.deepEqual(
      directory.entries.find((entry) => entry.package_id === packageId)?.presence,
      { present: true, callable: true },
    );
  }
});

test('Full keeps unbundled catalog products discoverable without projecting installs that require absent sources', async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), 'opl-catalog-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(path.join(root, 'opl', 'catalog-seed'), { recursive: true });
  await writeFile(path.join(root, 'opl', 'catalog-seed', 'catalog-index.json'), JSON.stringify(index));
  const changed = Promise.withResolvers<void>();
  const catalog = new OfficialSoftwareCatalog(changed.resolve, { runtimeRoot: root, fetchImpl: () => { throw new Error('offline'); } });
  catalog.read();
  await changed.promise;
  const row = catalog.read().entries.get('published');
  assert.equal(row?.installability.installable, false);
  assert.equal(row?.installability.reason, 'package_install_source_unavailable');
  assert.equal(catalog.read().entries.get('v2-published')?.selected_version, '1.2.4');
});

test('provider failure still permits a fast read and schedules no immediate retry', async () => {
  let requests = 0;
  const changed = Promise.withResolvers<void>();
  const catalog = new OfficialSoftwareCatalog(changed.resolve, {
    runtimeRoot: null, fetchImpl: async () => { requests++; throw new Error('offline'); },
  });
  const initial = catalog.read();
  assert.equal(initial.status, 'loading');
  await changed.promise;
  assert.equal(catalog.read().status, 'unavailable');
  assert.deepEqual(projectCatalogEntries(catalog.read(), new Set()), []);
  assert.equal(requests, 1);
});

test('a failed refresh preserves the last good public catalog and a later request recovers', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: new Date('2026-01-01') });
  let online = true;
  let changed = Promise.withResolvers<void>();
  const catalog = new OfficialSoftwareCatalog(() => changed.resolve(), {
    runtimeRoot: null, fetchImpl: async () => {
      if (!online) throw new Error('offline');
      return Response.json(index);
    },
  });
  catalog.read();
  await changed.promise;
  const lastGood = catalog.read().entries;
  assert.ok(lastGood.has('published'));
  changed = Promise.withResolvers<void>();
  online = false;
  t.mock.timers.tick(5 * 60_000);
  catalog.read();
  assert.equal(catalog.read().status, 'ready');
  t.mock.timers.tick(10 * 60_000);
  assert.equal(catalog.read().entries, lastGood);
  await changed.promise;
  assert.equal(catalog.read().status, 'stale');
  assert.equal(catalog.read().entries, lastGood);
  changed = Promise.withResolvers<void>();
  online = true;
  t.mock.timers.tick(30_000);
  catalog.read();
  await changed.promise;
  assert.equal(catalog.read().status, 'ready');
});

test('authorized private source overlays installability and selected version only for trusted authorized sources', async () => {
  const privatePkg = {
    package_id: 'private-med',
    software_type: 'agent',
    version: '1.0.0',
    visibility: 'authorized_only',
    manifest: {
      package_id: 'private-med',
      source_repo: 'https://github.com/gaofeng21cn/private-med.git',
      display_name: 'Internal Private Name',
      presentation: { description_i18n: { 'zh-CN': 'internal only description' } },
      codex_surface: {
        configured_codex_plugin_carrier: {
          publication_ref: 'ghcr.io/gaofeng21cn/one-person-lab-private-packages/private-med:latest-stable',
        },
      },
      v2_release: {
        version: '1.4.0',
        source_commit: 'a'.repeat(40),
        payload_manifest_ref: 'payloads/private-med-1.4.0.json',
        payload_sha256: 'sha256:' + 'b'.repeat(64),
      },
    },
    public_summary: {
      owner_source_repo: 'https://github.com/gaofeng21cn/private-med.git',
      display_name: 'Private Med Summary',
      description_i18n: { 'en-US': 'Approved public summary' },
    },
  };
  const ready = Promise.withResolvers<void>();
  const catalog = new OfficialSoftwareCatalog(ready.resolve, {
    runtimeRoot: null,
    fetchImpl: async () => Response.json({
      schema_version: 'opl_software_catalog_index.v1',
      catalog_id: 'public-registry:opl',
      packages: [privatePkg],
    }),
  });
  catalog.read();
  await ready.promise;
  const snapshot = catalog.read();
  const baseProjection = projectPackageDirectory([], { enabled: new Map(), shortcuts: new Map() }, snapshot, {
    getInstallSource: () => null,
  });

  // Untrusted / unauthorized stays non-installable and redacted
  const unauthedRow = baseProjection.directory.entries[0] as Record<string, any>;
  assert.equal(unauthedRow.display_name, 'Private Med Summary');
  assert.equal(unauthedRow.installability.installable, false);
  assert.equal(unauthedRow.package_access.download_allowed, false);
  assert.deepEqual(unauthedRow.available_actions, []);
  assert.equal(unauthedRow.selected_version, undefined);

  // Wrong source stays non-installable
  const wrongSource = applyAuthorizedPrivatePackageOverlay(
    baseProjection,
    snapshot,
    new Set(['github-packages:other-owner']),
    [],
    { getInstallSource: () => null },
  );
  assert.equal((wrongSource.directory.entries[0] as Record<string, any>).installability.installable, false);

  // Authorized source projects installability + v2 selected_version without leaking internal description
  const authed = applyAuthorizedPrivatePackageOverlay(
    baseProjection,
    snapshot,
    new Set(['github-packages:gaofeng21cn']),
    [],
    { getInstallSource: () => null },
  );
  const authedRow = authed.directory.entries[0] as Record<string, any>;
  assert.equal(authedRow.installability.installable, true);
  assert.equal(authedRow.package_access.status, 'authorized');
  assert.equal(authedRow.package_access.download_allowed, true);
  assert.equal(authedRow.selected_version, '1.4.0');
  assert.equal(authedRow.recommended_action, 'agent_package_install');
  assert.ok(!JSON.stringify(authedRow).includes('internal only description'));
});

test('Cloud entitlements overlay authorizes listed and unlisted restricted packages and projects denied/expired states', async () => {
  const listedEntitled = catalogEntry('private-entitled', true);
  const listedDenied = catalogEntry('private-denied', true);
  const catalog = new OfficialSoftwareCatalog(() => {}, {
    runtimeRoot: null,
    fetchImpl: async () => Response.json({
      schema_version: 'opl_software_catalog_index.v1',
      catalog_id: 'public-registry:opl',
      packages: [
        { ...listedEntitled, public_summary: { owner_source_repo: listedEntitled.manifest.source_repo, display_name: 'Entitled Pkg' } },
        { ...listedDenied, public_summary: { owner_source_repo: listedDenied.manifest.source_repo, display_name: 'Denied Pkg' } },
      ],
    }),
  });
  await catalog.refresh();
  const snapshot = catalog.read();
  const baseProjection = projectPackageDirectory([], { enabled: new Map(), shortcuts: new Map() }, snapshot, {
    getInstallSource: () => null,
  });

  const overlaid = applyAuthorizedPrivatePackageOverlay(
    baseProjection,
    snapshot,
    new Set(),
    [],
    { getInstallSource: () => null },
    undefined,
    {
      status: 'authorized',
      packages: new Map([
        ['private-entitled', { package_id: 'private-entitled', enabled: true, selected_version: '2.1.0' }],
        ['unlisted-pro', { package_id: 'unlisted-pro', enabled: true, selected_version: '0.8.0', display_name: 'Unlisted Pro', description: 'Restricted addon' }],
      ]),
    },
  );
  const byId = new Map(overlaid.directory.entries.map(item => [String(item.package_id), item as Record<string, any>]));
  assert.equal(byId.get('private-entitled')?.installability.installable, true);
  assert.equal(byId.get('private-entitled')?.package_access.provider_id, 'opl_cloud');
  assert.equal(byId.get('unlisted-pro')?.installability.installable, true);
  assert.equal(byId.get('unlisted-pro')?.package_access.provider_id, 'opl_cloud');
  assert.equal(byId.get('unlisted-pro')?.selected_version, '0.8.0');
  assert.equal(byId.get('private-denied')?.installability.installable, false);
  assert.equal(byId.get('private-denied')?.package_access.status, 'forbidden');
  assert.equal(byId.get('private-denied')?.installability.reason, 'package_not_entitled');

  const expiredOverlay = applyAuthorizedPrivatePackageOverlay(
    baseProjection,
    snapshot,
    new Set(),
    [],
    { getInstallSource: () => null },
    undefined,
    { status: 'expired', packages: new Map() },
  );
  const expiredRow = expiredOverlay.directory.entries[0] as Record<string, any>;
  assert.equal(expiredRow.package_access.status, 'expired');
  assert.equal(expiredRow.installability.reason, 'gateway_session_expired');
});

test('user-facing extensions retain software catalog_scope after install while headless skill extensions stay dependency, and size/date metadata projects cleanly', async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), 'opl-ext-scope-'));
  t.after(() => rm(root, { recursive: true, force: true }));

  const flowEntry = {
    package_id: 'opl-flow',
    software_type: 'extension',
    version: '0.1.3',
    selected_version: '0.1.3',
    published_at: '2026-12-07T08:30:00Z',
    archive_bytes: 184_320,
    unpacked_bytes: 512_000,
    visibility: 'public',
    manifest: {
      package_id: 'opl-flow',
      package_role: 'extension',
      source_repo: 'https://github.com/gaofeng21cn/opl-flow.git',
      display_name: 'OPL Flow',
      presentation: { description_i18n: { 'zh-CN': '工作流编排扩展', 'en-US': 'Workflow orchestration extension' } },
      codex_surface: {
        configured_codex_plugin_carrier: {
          publication_ref: 'ghcr.io/gaofeng21cn/one-person-lab-packages/opl-flow:stable',
        },
      },
      v2_release: {
        version: '0.1.3',
        source_commit: 'e'.repeat(40),
        payload_manifest_ref: 'payloads/opl-flow-0.1.3.json',
        payload_sha256: 'sha256:' + 'f'.repeat(64),
        published_at: '2026-12-07T08:30:00Z',
        archive_bytes: 184_320,
        unpacked_bytes: 512_000,
      },
    },
  };

  const catalog = new OfficialSoftwareCatalog(() => {}, {
    runtimeRoot: null,
    fetchImpl: async () => Response.json({
      schema_version: 'opl_software_catalog_index.v1',
      catalog_id: 'public-registry:opl',
      packages: [flowEntry],
    }),
  });
  await catalog.refresh();
  const snapshot = catalog.read();
  const uninstalledFlow = snapshot.entries.get('opl-flow');
  assert.equal(uninstalledFlow?.catalog_scope, 'software');
  assert.equal(uninstalledFlow?.published_at, '2026-12-07T08:30:00Z');
  assert.equal(uninstalledFlow?.download_bytes, 184_320);
  assert.equal(uninstalledFlow?.unpacked_bytes, 512_000);

  const flowDir = writeMinimalV2Package(path.join(root, 'opl-flow'), {
    id: 'opl-flow',
    intent: 'extension',
  });
  const headlessDir = writeMinimalV2Package(path.join(root, 'headless-skill'), {
    id: 'headless-skill',
    intent: 'extension',
  });
  const flowManifest = readPackageManifestFromDir(flowDir).manifest;
  const headlessManifest = readPackageManifestFromDir(headlessDir).manifest;
  const records: InstalledPackageRecord[] = [
    {
      package_id: 'opl-flow',
      version: '0.1.3',
      intent: 'extension',
      origin: 'opl',
      install_mode: 'release',
      install_path: flowDir,
      content_digest: 'sha256:' + '1'.repeat(64),
      manifest: flowManifest,
      manifest_json: JSON.stringify(flowManifest),
      enabled: true,
      carrier_synced: true,
      codex_synced: true,
      installed_at: '2026-12-07T09:00:00Z',
      updated_at: '2026-12-07T09:05:00Z',
    },
    {
      package_id: 'headless-skill',
      version: '0.1.0',
      intent: 'extension',
      origin: 'local_dev',
      install_mode: 'dev_link',
      install_path: headlessDir,
      content_digest: 'sha256:' + '2'.repeat(64),
      manifest: headlessManifest,
      manifest_json: JSON.stringify(headlessManifest),
      enabled: true,
      carrier_synced: true,
      codex_synced: true,
      installed_at: '2026-12-07T09:00:00Z',
      updated_at: '2026-12-07T09:00:00Z',
    },
  ];

  const projected = projectPackageDirectory(
    records,
    { enabled: new Map(), shortcuts: new Map() },
    snapshot,
    { getInstallSource: (id) => (id === 'opl-flow' ? { kind: 'official', package_id: id } : null) },
  );
  const byId = new Map(projected.directory.entries.map((entry) => [String(entry.package_id), entry as Record<string, any>]));
  assert.equal(byId.get('opl-flow')?.catalog_scope, 'software');
  assert.equal(byId.get('opl-flow')?.published_at, '2026-12-07T08:30:00Z');
  assert.equal(byId.get('opl-flow')?.download_bytes, 184_320);
  assert.ok((byId.get('opl-flow')?.unpacked_bytes ?? 0) > 0);
  assert.ok(byId.get('opl-flow')?.available_actions.some((a: any) => a.action_id === 'package_app_set_enabled'));
  assert.ok(byId.get('opl-flow')?.available_actions.some((a: any) => a.action_id === 'agent_package_uninstall'));
  assert.equal(byId.get('headless-skill')?.catalog_scope, 'dependency');
});

test('projectRuntimeDependencies projects all 17 contract dependencies plus local host CLI probes with cached fast readback', () => {
  const codex = projectCodexRuntime();
  const agy = projectAgyRuntime();
  const deps = projectRuntimeDependencies({ codex, agy });
  assert.ok(deps.length >= 21);
  const ids = new Set(deps.map((item) => item.dependency_id));
  for (const expected of [
    'agy-cli', 'codex-cli', 'mineru-open-api', 'playwright-mcp', 'officecli',
    'bun', 'uv', 'python', 'node', 'go', 'zstd', 'rg', 'fd', 'jq', 'rtk', 'xberg', 'typst',
    'ffmpeg', 'gh', 'git', 'docker',
  ]) {
    assert.ok(ids.has(expected), `missing runtime dependency projection: ${expected}`);
  }
  assert.equal(projectRuntimeDependencies({ codex, agy }), deps);
});

test('projectPackageDirectory falls back to Chinese summary when description zh-CN is an ASCII duplicate of en-US', async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), 'opl-pkg-zh-fallback-'));
  t.after(() => rm(root, { recursive: true, force: true }));

  const pkgDir = writeMinimalV2Package(path.join(root, 'mas'), {
    id: 'mas',
    version: '0.3.13',
    intent: 'agent',
    extraManifest: {
      identity: {
        id: 'mas',
        version: '0.3.13',
        intent: 'agent',
        name: { 'zh-CN': 'mas', 'en-US': 'mas' },
        publisher: 'One Person Lab',
        summary: { 'zh-CN': '医学研究选题、文献分析与论文写作。', 'en-US': 'Medical research planning and writing.' },
        description: { 'zh-CN': 'Installs the MedAutoScience domain pack.', 'en-US': 'Installs the MedAutoScience domain pack.' },
      },
    },
  });
  const manifest = readPackageManifestFromDir(pkgDir).manifest;
  const projected = projectPackageDirectory(
    [{
      package_id: 'mas',
      version: '0.3.13',
      intent: 'agent',
      origin: 'opl',
      install_mode: 'release',
      install_path: pkgDir,
      content_digest: 'sha256:' + '3'.repeat(64),
      manifest,
      manifest_json: JSON.stringify(manifest),
      enabled: true,
      carrier_synced: true,
      codex_synced: true,
    }],
    { enabled: new Map(), shortcuts: new Map() },
    { status: 'ready', entries: new Map(), repositories: new Map(), privateAccess: new Map() },
    { getInstallSource: () => null },
  );
  const entry = projected.directory.entries.find((item) => item.package_id === 'mas');
  assert.equal(entry?.description_i18n?.['zh-CN'], '医学研究选题、文献分析与论文写作。');
  assert.equal(entry?.description_i18n?.['en-US'], 'Installs the MedAutoScience domain pack.');
});

test('projectPackageDirectory prefers newer catalog display name for renamed official releases and missing paths', async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), 'opl-pkg-rename-display-'));
  t.after(() => rm(root, { recursive: true, force: true }));

  const renamedCatalogEntry = {
    package_id: 'rca',
    software_type: 'agent',
    version: '0.3.19',
    visibility: 'public' as const,
    manifest: {
      package_id: 'rca',
      source_repo: 'https://github.com/gaofeng21cn/opl-slideforge.git',
      display_name: 'OPL SlideForge',
      presentation: {
        display_name_i18n: { 'zh-CN': 'OPL SlideForge', 'en-US': 'OPL SlideForge' },
        description_i18n: { 'en-US': 'SlideForge presentation agent' },
      },
      codex_surface: {
        configured_codex_plugin_carrier: { publication_ref: 'ghcr.io/gaofeng21cn/one-person-lab-packages/rca:stable' },
      },
    },
  };
  const changed = Promise.withResolvers<void>();
  const catalog = new OfficialSoftwareCatalog(changed.resolve, {
    runtimeRoot: null,
    fetchImpl: async () => Response.json({
      schema_version: 'opl_software_catalog_index.v1',
      catalog_id: 'public-registry:opl',
      packages: [renamedCatalogEntry],
    }),
  });
  catalog.read();
  await changed.promise;

  // Case A: official release installed before rename (v0.3.13 "RedCube AI", newer catalog 0.3.19 "OPL SlideForge")
  const releaseDir = writeMinimalV2Package(path.join(root, 'release-rca'), {
    id: 'rca',
    version: '0.3.13',
    intent: 'agent',
    extraManifest: {
      identity: {
        id: 'rca',
        version: '0.3.13',
        intent: 'agent',
        name: { 'zh-CN': 'RedCube AI', 'en-US': 'RedCube AI' },
        repository: 'https://github.com/gaofeng21cn/redcube-ai',
        publisher: 'One Person Lab',
        summary: { 'zh-CN': '演示生成', 'en-US': 'Presentation' },
      },
    },
  });
  const releaseManifest = readPackageManifestFromDir(releaseDir).manifest;
  const releaseProjected = projectPackageDirectory(
    [{
      package_id: 'rca',
      version: '0.3.13',
      intent: 'agent',
      origin: 'opl',
      install_mode: 'release',
      install_path: releaseDir,
      content_digest: 'sha256:' + '4'.repeat(64),
      manifest: releaseManifest,
      manifest_json: JSON.stringify(releaseManifest),
      enabled: true,
      carrier_synced: true,
      codex_synced: true,
    }],
    { enabled: new Map(), shortcuts: new Map() },
    catalog.read(),
    { getInstallSource: () => ({ kind: 'official', package_id: 'rca' }) },
  );
  const releaseRow = releaseProjected.directory.entries.find((item) => item.package_id === 'rca');
  assert.equal(releaseRow?.display_name, 'OPL SlideForge');
  assert.equal(releaseRow?.display_name_i18n?.['zh-CN'], 'OPL SlideForge');

  // Case B: local dev_link whose path is missing on disk falls back to catalog name when catalog exists
  const devMissingProjected = projectPackageDirectory(
    [{
      package_id: 'rca',
      version: '0.3.13',
      intent: 'agent',
      origin: 'local_dev',
      install_mode: 'dev_link',
      install_path: path.join(root, 'does-not-exist'),
      content_digest: 'sha256:' + '5'.repeat(64),
      manifest: releaseManifest,
      manifest_json: JSON.stringify(releaseManifest),
      enabled: true,
      carrier_synced: true,
      codex_synced: true,
    }],
    { enabled: new Map(), shortcuts: new Map() },
    catalog.read(),
    { getInstallSource: () => null },
  );
  const missingRow = devMissingProjected.directory.entries.find((item) => item.package_id === 'rca');
  assert.equal(missingRow?.display_name, 'OPL SlideForge');
});
