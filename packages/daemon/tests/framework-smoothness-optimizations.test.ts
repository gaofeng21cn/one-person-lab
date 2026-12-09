import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, it as _node_it } from 'node:test';
import { CAN_BIND_UNIX_SOCKET } from '../../core/tests/helpers/socket-capability.ts';
const it: typeof _node_it = CAN_BIND_UNIX_SOCKET ? _node_it : Object.assign(((...args: any[]) => (_node_it.skip as any)(...args)) as any, _node_it);
import type { AppStateSnapshot } from '../src/state/app-state-cache.ts';
import {
  connectTestRpc,
  createDaemonSandbox,
  writeMinimalV2Package,
  type DaemonSandbox,
} from './helpers/sandbox.ts';

const sandboxes: DaemonSandbox[] = [];

function trackSandbox(): DaemonSandbox {
  const sb = createDaemonSandbox();
  sandboxes.push(sb);
  return sb;
}

afterEach(async () => {
  while (sandboxes.length > 0) {
    await sandboxes.pop()!.cleanup();
  }
});

describe('OPL Framework module smoothness: knowledge CLI, workspace prune, carrier_sync_state, project_catalog & opl.cloud connector', () => {
  it('supports opl knowledge CLI lifecycle, disambiguates opl sources --help, and prunes missing workspaces', async () => {
    const sb = trackSandbox();
    await sb.startInProcess();

    const sourcesHelp = await sb.spawnCli(['sources', '--help']);
    assert.equal(sourcesHelp.code, 0);
    assert.match(sourcesHelp.stdout, /opl knowledge/);

    const knowledgeHelp = await sb.spawnCli(['knowledge', '--help']);
    assert.equal(knowledgeHelp.code, 0);
    assert.match(knowledgeHelp.stdout, /Usage: opl knowledge/);

    const wsKeepDir = path.join(sb.root, 'ws-keep');
    const wsGoneDir = path.join(sb.root, 'ws-gone');
    const notesDir = path.join(sb.root, 'notes-vault');
    fs.mkdirSync(wsKeepDir, { recursive: true });
    fs.mkdirSync(wsGoneDir, { recursive: true });
    fs.mkdirSync(notesDir, { recursive: true });
    fs.writeFileSync(path.join(notesDir, 'guide.md'), '# Guide v1\n', 'utf8');

    const wsKeep = await sb.spawnCli(['workspace', 'init', wsKeepDir, '--name', 'KeepWS', '--domain', 'sample-agent', '--json']);
    assert.equal(wsKeep.code, 0, wsKeep.stderr);
    const keepId = (wsKeep.json as { workspace_id: string }).workspace_id;

    const wsGone = await sb.spawnCli(['workspace', 'init', wsGoneDir, '--name', 'GoneWS', '--json']);
    assert.equal(wsGone.code, 0, wsGone.stderr);
    const goneId = (wsGone.json as { workspace_id: string }).workspace_id;

    const added = await sb.spawnCli([
      'knowledge',
      'add',
      notesDir,
      '--workspace',
      keepId,
      '--id',
      'lab.guide.notes',
      '--scope',
      'long_term_topic',
      '--adapter',
      'local_dir',
      '--json',
    ]);
    assert.equal(added.code, 0, added.stdout + added.stderr);
    assert.equal((added.json as { source_id: string }).source_id, 'lab.guide.notes');

    const checked = await sb.spawnCli(['knowledge', 'check', 'lab.guide.notes', '--json']);
    assert.equal(checked.code, 0, checked.stdout + checked.stderr);
    assert.equal((checked.json as { status: string }).status, 'active');

    const listed = await sb.spawnCli(['knowledge', 'list', '--workspace', keepId, '--json']);
    assert.equal(listed.code, 0);
    assert.equal((listed.json as { sources: Array<{ source_id: string }> }).sources.length, 1);

    const proposed = await sb.spawnCli([
      'knowledge',
      'writeback',
      'propose',
      '--workspace',
      keepId,
      '--source',
      'lab.guide.notes',
      '--target',
      'guide.md',
      '--content',
      '# Guide v2\nSmooth writeback.\n',
      '--json',
    ]);
    assert.equal(proposed.code, 0, proposed.stdout + proposed.stderr);
    const proposalId = (proposed.json as { proposal_id: string }).proposal_id;
    assert.ok(typeof proposalId === 'string' && proposalId.length > 3, `unexpected proposal_id: ${proposalId}`);

    const committed = await sb.spawnCli([
      'knowledge',
      'writeback',
      'commit',
      '--workspace',
      keepId,
      '--proposal-id',
      proposalId,
      '--source',
      'lab.guide.notes',
      '--target',
      'guide.md',
      '--content',
      '# Guide v2\nSmooth writeback.\n',
      '--json',
    ]);
    assert.equal(committed.code, 0, committed.stdout + committed.stderr);
    assert.equal((committed.json as { committed: boolean }).committed, true);
    assert.equal(fs.readFileSync(path.join(notesDir, 'guide.md'), 'utf8'), '# Guide v2\nSmooth writeback.\n');

    fs.rmSync(wsGoneDir, { recursive: true, force: true });
    const dryPrune = await sb.spawnCli(['workspace', 'prune', '--dry-run', '--json']);
    assert.equal(dryPrune.code, 0, dryPrune.stdout + dryPrune.stderr);
    assert.deepEqual(
      (dryPrune.json as { pruned: Array<{ workspace_id: string }> }).pruned.map((p) => p.workspace_id),
      [goneId],
    );

    const realPrune = await sb.spawnCli(['workspace', 'prune', '--json']);
    assert.equal(realPrune.code, 0, realPrune.stdout + realPrune.stderr);
    const afterList = await sb.spawnCli(['workspace', 'list', '--json']);
    assert.deepEqual(
      (afterList.json as { workspaces: Array<{ workspace_id: string }> }).workspaces.map((w) => w.workspace_id),
      [keepId],
    );
  });

  it('distinguishes carrier_sync_state not_applicable for pure apps, populates project_catalog for domain workspaces, and registers built-in opl.cloud provider', async () => {
    const sb = trackSandbox();
    await sb.startInProcess();

    const pureAppDir = writeMinimalV2Package(path.join(sb.root, 'pure-app'), {
      id: 'pure-app',
      intent: 'app',
    });
    const agentDir = writeMinimalV2Package(path.join(sb.root, 'sample-agent'), {
      id: 'sample-agent',
      intent: 'agent',
      withSkill: true,
    });

    const linkApp = await sb.spawnCli(['pack', 'link', pureAppDir, '--no-codex-sync', '--json']);
    assert.equal(linkApp.code, 0, linkApp.stderr);
    const linkAgent = await sb.spawnCli(['pack', 'link', agentDir, '--no-codex-sync', '--json']);
    assert.equal(linkAgent.code, 0, linkAgent.stderr);

    const domainWsDir = path.join(sb.root, 'domain-project');
    fs.mkdirSync(domainWsDir, { recursive: true });
    const wsInit = await sb.spawnCli([
      'workspace',
      'init',
      domainWsDir,
      '--name',
      'Domain Project',
      '--domain',
      'sample-agent',
      '--json',
    ]);
    assert.equal(wsInit.code, 0, wsInit.stderr);

    const addCloudConn = await sb.spawnCli([
      'connect',
      'add',
      '--connection-id',
      'opl-cloud-main',
      '--provider-type',
      'opl.cloud',
      '--display-name',
      'OPL Cloud',
      '--credential-handle',
      'provider:opl-cloud:default',
      '--json',
    ]);
    assert.equal(addCloudConn.code, 0, addCloudConn.stdout + addCloudConn.stderr);

    const checkCloudConn = await sb.spawnCli(['connect', 'check', 'opl-cloud-main', '--json']);
    assert.equal(checkCloudConn.code, 0, checkCloudConn.stdout + checkCloudConn.stderr);
    assert.equal((checkCloudConn.json as { ok: boolean }).ok, true);

    const client = await connectTestRpc(sb.sessionPath, 'opl_app', '2.0');
    try {
      const state = (await client.call('app.state.get', {
        profile: 'full',
        include_setup: true,
      })) as AppStateSnapshot & { app_state: Record<string, unknown> };

      const pureAppSummary = state.packages.find((p) => p.package_id === 'pure-app');
      const agentSummary = state.packages.find((p) => p.package_id === 'sample-agent');
      assert.equal(pureAppSummary?.carrier_sync_state, 'not_applicable');
      assert.equal(agentSummary?.carrier_sync_state, 'not_synced');

      const dirEntries = state.app_state.agent_packages.directory.entries as Array<Record<string, unknown>>;
      const pureAppEntry = dirEntries.find((e) => e.package_id === 'pure-app');
      assert.equal(pureAppEntry?.codex_surface_state, 'not_applicable');
      assert.equal(pureAppEntry?.carrier_sync_state, 'not_applicable');

      const projectCatalog = state.app_state.operator.workbench.work_item_projection_v2.project_catalog;
      assert.equal(
        projectCatalog.some((p) => p.agent_id === 'sample-agent' && p.display_name === 'Domain Project'),
        true,
      );

      // transport_bindings remains strictly backward-compatible while external_bridges provides unified health summary
      assert.equal(state.app_state.transport_bindings?.surface_kind, 'opl_app_transport_bindings_projection.v1');
      assert.equal(state.app_state.transport_bindings?.status, 'unavailable');
      const bridges = state.app_state.settings_control_center?.app_settings_read_model.external_bridges;
      assert.equal(bridges?.surface_kind, 'opl_external_bridges_projection.v1');
      assert.equal(bridges?.configured_connection_count, 1);
      assert.equal(bridges?.active_connection_count, 1);
      assert.equal(bridges?.channel_runtime_owner, 'opl_studio_host');
    } finally {
      client.close();
    }
  });
});
