import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test as _node_test } from 'node:test';
import { CAN_BIND_UNIX_SOCKET } from '../../core/tests/helpers/socket-capability.ts';
const test: typeof _node_test = CAN_BIND_UNIX_SOCKET ? _node_test : Object.assign(((...args: any[]) => (_node_test.skip as any)(...args)) as any, _node_test);
import type { AppStateSnapshot } from '../src/state/app-state-cache.ts';
import { connectTestRpc, createDaemonSandbox } from './helpers/sandbox.ts';

test('fast App state exposes default Agent presets and honors shortcut visibility', async t => {
  const sandbox = createDaemonSandbox();
  t.after(() => sandbox.cleanup());
  await sandbox.startInProcess();

  const packageId = 'skill-agent';
  const root = path.join(sandbox.workspaceDir, packageId);
  for (const id of ['primary', 'optional']) {
    const dir = path.join(root, 'skills', id);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'SKILL.md'), `---\nname: ${id}\ndescription: Fixture Skill\n---\n`);
  }
  const label = { 'en-US': 'Skill Agent', 'zh-CN': '技能助手' };
  fs.writeFileSync(path.join(root, 'opl-package.json'), JSON.stringify({
    schema_version: 'opl.package.v2',
    identity: {
      id: packageId, version: '1.0.0', intent: 'agent', name: label, summary: label, publisher: 'Fixture',
      home_shortcuts: [
        { id: 'optional', label, default_visible: false, target: { kind: 'agent', ref: 'optional' } },
        { id: 'open', label, default_visible: true, target: { kind: 'agent', ref: packageId } },
      ],
    },
    provides: { skills: [
      { id: 'primary', path: 'skills/primary', exposure: 'default' },
      { id: 'optional', path: 'skills/optional', exposure: 'opt_in' },
    ] },
  }));
  const link = await sandbox.spawnCli(['pack', 'link', root, '--json']);
  assert.equal(link.code, 0, link.stderr);
  const sync = await sandbox.spawnCli(['pack', 'sync', 'codex', '--json']);
  assert.equal(sync.code, 0, sync.stderr);

  const client = await connectTestRpc(sandbox.sessionPath, 'opl_app', '2.0');
  try {
    const read = async () => {
      const state = await client.call('app.state.get', { profile: 'fast' }) as AppStateSnapshot;
      const projection = state.app_state.agent_packages;
      const entry = projection.directory.entries.find(row => row.package_id === packageId);
      assert.ok(entry && 'codex_surface_state' in entry);
      return { entry, status: projection.status_index.packages[packageId] };
    };
    const eligible = await read();
    assert.equal(eligible.entry.codex_visible, true);
    assert.deepEqual(eligible.entry.readiness, { status: 'installed', operational_ready: true, launch_allowed: true });
    assert.deepEqual(eligible.entry.capability_metadata, { required_skill_ids: ['primary'], optional_skill_refs: ['optional'] });
    assert.equal(eligible.entry.home_shortcuts[1]?.route?.codex_visible_entry, 'skill-agent:primary');
    assert.deepEqual(eligible.status?.home_shortcut_preferences, []);

    const readPackage = async (includeCodexSkillDirectory = false) => {
      const listed = await client.call('pack.list', {
        intent: 'agent', enabled_only: true, include_codex_skill_directory: includeCodexSkillDirectory,
      }) as {
        codex_skill_directory_supported?: true;
        packages: Array<{ package_id: string; codex_skill_directory?: string }>;
      };
      assert.equal(listed.codex_skill_directory_supported, includeCodexSkillDirectory ? true : undefined);
      return listed.packages.find(pkg => pkg.package_id === packageId);
    };
    assert.equal((await readPackage())?.codex_skill_directory, undefined);
    const carrier = path.join(sandbox.marketplaceDir, 'plugins', packageId, 'skills');
    assert.equal((await readPackage(true))?.codex_skill_directory, fs.realpathSync(carrier));
    fs.rmSync(path.join(carrier, 'optional'), { recursive: true });
    assert.equal((await readPackage(true))?.codex_skill_directory, fs.realpathSync(carrier));
    fs.writeFileSync(path.join(carrier, 'undeclared.md'), 'Unrelated Markdown');
    fs.writeFileSync(path.join(carrier, '.DS_Store'), 'finder-noise');
    assert.equal((await readPackage(true))?.codex_skill_directory, fs.realpathSync(carrier));
    fs.rmSync(path.join(carrier, '.DS_Store'));
    fs.rmSync(path.join(carrier, 'undeclared.md'));
    const pluginManifestPath = path.join(carrier, '..', '.codex-plugin', 'plugin.json');
    const pluginManifest = JSON.parse(fs.readFileSync(pluginManifestPath, 'utf8'));
    fs.writeFileSync(pluginManifestPath, JSON.stringify({ ...pluginManifest, version: '0.9.0' }));
    assert.equal((await readPackage(true))?.codex_skill_directory, undefined);

    await client.call('app.action.execute', {
      action_id: 'agent_package_preferences_set',
      payload: { package_id: packageId, shortcut_id: 'optional', visible: true },
    });
    const optedIn = await read();
    assert.equal(optedIn.entry.codex_visible, false);
    assert.deepEqual(optedIn.entry.readiness, { status: 'installed' });
    assert.equal(optedIn.entry.home_shortcuts[0]?.route?.codex_visible_entry, 'skill-agent:optional');
    assert.deepEqual(optedIn.status?.home_shortcut_preferences, optedIn.entry.home_shortcut_preferences);
    assert.equal(optedIn.status?.home_shortcut_preferences.find(p => p.shortcut_id === 'optional')?.visible, true);
  } finally {
    client.close();
  }
});
