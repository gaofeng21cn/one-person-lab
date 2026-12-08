import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createClientContext } from '@opl/core';
import { registerAppRoutes } from '../src/rpc/routes/app.ts';
import type { RpcHandler, SocketConnectionState } from '../src/server/socket-server.ts';
import { DaemonRuntime } from '../src/state/runtime.ts';

test('Daemon projects supplemental offline packs, dependency links, dry-run plans, install/uninstall, and external receipt invalidation', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'opl-sup-test-'));
  const stateDir = path.join(root, 'state');
  const cacheRoot = path.join(root, 'supplemental-cache');
  const prevCacheRoot = process.env.OPL_SUPPLEMENTAL_CACHE_ROOT;
  process.env.OPL_SUPPLEMENTAL_CACHE_ROOT = cacheRoot;

  const runtime = DaemonRuntime.start({ stateDir });
  const handlers = new Map<string, RpcHandler>();
  registerAppRoutes(handlers, runtime);
  const conn: SocketConnectionState = {
    authenticated: true,
    clientContext: createClientContext({
      session_id: 'test-sess',
      client_kind: 'opl_app',
    }),
  } as unknown as SocketConnectionState;

  t.after(async () => {
    await runtime.shutdown();
    if (prevCacheRoot === undefined) {
      delete process.env.OPL_SUPPLEMENTAL_CACHE_ROOT;
    } else {
      process.env.OPL_SUPPLEMENTAL_CACHE_ROOT = prevCacheRoot;
    }
    fs.rmSync(root, { recursive: true, force: true });
  });

  // 1. Prepare a capability package with a supplemental profile handler
  const assetsSrc = path.join(root, 'demo-assets-src');
  fs.mkdirSync(path.join(assetsSrc, 'tools'), { recursive: true });
  fs.mkdirSync(path.join(assetsSrc, 'skills', 'demo-assets'), { recursive: true });
  fs.writeFileSync(
    path.join(assetsSrc, 'skills', 'demo-assets', 'SKILL.md'),
    '---\nname: demo-assets\ndescription: Demo assets skill\n---\n# Demo Assets\n',
  );
  fs.writeFileSync(
    path.join(assetsSrc, 'tools', 'supplemental.mjs'),
    [
      "import fs from 'node:fs';",
      "import path from 'node:path';",
      "const req = JSON.parse(fs.readFileSync(0, 'utf8'));",
      "const cacheDir = req.cache_dir;",
      "const packDir = path.join(cacheDir, 'offline', 'versions', 'v1');",
      "const marker = path.join(cacheDir, `opl-supplemental-${req.profile_id}.json`);",
      "if (req.operation === 'install') {",
      "  fs.mkdirSync(packDir, { recursive: true });",
      "  fs.writeFileSync(path.join(packDir, 'payload.bin'), 'papercut-runtime-bytes');",
      "  fs.writeFileSync(marker, JSON.stringify({",
      "    schema_version: 'opl.supplemental_receipt.v1',",
      "    package_id: req.package_id,",
      "    profile_id: req.profile_id,",
      "    version: req.version,",
      "    installed: true,",
      "    location: packDir,",
      "    installed_bytes: 144365247,",
      "    file_count: 186,",
      "    updated_at: '2026-12-08T00:00:00Z'",
      "  }, null, 2));",
      "  process.stdout.write(JSON.stringify({",
      "    schema_version: 'opl-package-supplemental-response.v1',",
      "    package_id: req.package_id,",
      "    profile_id: req.profile_id,",
      "    operation: 'install',",
      "    ok: true,",
      "    result: { status: 'installed', installations: [{ location: packDir, size_bytes: 144365247, file_count: 186 }] }",
      "  }));",
      "} else if (req.operation === 'uninstall') {",
      "  fs.rmSync(packDir, { recursive: true, force: true });",
      "  fs.rmSync(marker, { force: true });",
      "  process.stdout.write(JSON.stringify({",
      "    schema_version: 'opl-package-supplemental-response.v1',",
      "    package_id: req.package_id,",
      "    profile_id: req.profile_id,",
      "    operation: 'uninstall',",
      "    ok: true,",
      "    result: { status: 'uninstalled', installations: [] }",
      "  }));",
      "}",
    ].join('\n'),
  );
  fs.writeFileSync(
    path.join(assetsSrc, 'opl-package.json'),
    JSON.stringify({
      schema_version: 'opl.package.v2',
      identity: {
        id: 'demo-assets',
        version: '0.3.0',
        intent: 'extension',
        name: { 'zh-CN': '示例素材库', 'en-US': 'Demo Assets' },
        summary: { 'zh-CN': '轻量目录与离线加速包', 'en-US': 'Catalog core and offline pack' },
        publisher: 'one-person-lab',
      },
      provides: {
        module_ids: ['demo-assets.media'],
        skills: [{ id: 'demo-assets', path: 'skills/demo-assets', exposure: 'opt_in' }],
      },
      distribution: {
        oci: 'ghcr.io/example/demo-assets',
        visibility: 'public',
        supplemental_profiles: [
          {
            id: 'studio-pack',
            label: { 'zh-CN': '立体剪纸离线加速包', 'en-US': 'Studio Offline Pack' },
            summary: { 'zh-CN': '预置活跃素材免联网等待', 'en-US': 'Preload active assets' },
            oci: 'ghcr.io/example/demo-assets',
            approximate_download_bytes: 144_365_247,
            approximate_unpacked_bytes: 151_010_000,
            handler: {
              kind: 'cli',
              argv: ['node', './tools/supplemental.mjs'],
              transport: 'stdin_json_stdout_json',
            },
          },
        ],
      },
    }),
  );

  // 2. Prepare a consumer agent package depending on demo-assets
  const agentSrc = path.join(root, 'demo-agent-src');
  fs.mkdirSync(path.join(agentSrc, 'skills', 'demo-agent'), { recursive: true });
  fs.writeFileSync(
    path.join(agentSrc, 'skills', 'demo-agent', 'SKILL.md'),
    '---\nname: demo-agent\ndescription: Demo agent skill\n---\n# Demo Agent\n',
  );
  fs.writeFileSync(
    path.join(agentSrc, 'opl-package.json'),
    JSON.stringify({
      schema_version: 'opl.package.v2',
      identity: {
        id: 'demo-agent',
        version: '1.0.0',
        intent: 'agent',
        name: { 'zh-CN': '示例智能体', 'en-US': 'Demo Agent' },
        summary: { 'zh-CN': '消费示例素材库', 'en-US': 'Consumes demo assets' },
        publisher: 'one-person-lab',
      },
      dependencies: {
        packages: [
          {
            id: 'demo-assets',
            presence: 'required',
            required_capabilities: ['demo-assets'],
            required_module_ids: ['demo-assets.media'],
          },
        ],
      },
      provides: {
        skills: [{ id: 'demo-agent', path: 'skills/demo-agent', exposure: 'default' }],
      },
    }),
  );

  await runtime.packService.install({ source: { kind: 'local_dir', path: assetsSrc }, syncCodex: false });
  await runtime.packService.install({ source: { kind: 'local_dir', path: agentSrc }, syncCodex: false });
  runtime.appStateCache.invalidate();

  const callRpc = async (method: string, params: Record<string, unknown>) => {
    const handler = handlers.get(method);
    assert.ok(handler, `Missing RPC handler: ${method}`);
    return (await handler(params, conn)) as any;
  };

  const getEntries = async () => {
    const state = await callRpc('app.state.get', { profile: 'fast' });
    return state.app_state.agent_packages.directory.entries as Array<Record<string, any>>;
  };

  // Initial projection: catalog-only installed, supplemental not installed, dependency graph linked
  let entries = await getEntries();
  let assetsEntry = entries.find(e => e.package_id === 'demo-assets')!;
  const agentEntry = entries.find(e => e.package_id === 'demo-agent')!;
  assert.ok(assetsEntry);
  assert.ok(agentEntry);
  assert.deepEqual(assetsEntry.required_by_package_ids, ['demo-agent']);
  assert.equal(agentEntry.dependency_readiness.checks.length, 1);
  assert.equal(agentEntry.dependency_readiness.checks[0].package_id, 'demo-assets');
  assert.equal(agentEntry.dependency_readiness.checks[0].status, 'ready');
  assert.equal(assetsEntry.supplemental_profiles.length, 1);
  assert.equal(assetsEntry.supplemental_profiles[0].profile_id, 'studio-pack');
  assert.equal(assetsEntry.supplemental_profiles[0].installed, false);
  assert.equal(assetsEntry.supplemental_profiles[0].can_install, true);
  assert.equal(assetsEntry.supplemental_profiles[0].approximate_download_bytes, 144_365_247);
  assert.ok(
    assetsEntry.available_actions.some(
      (a: any) => a.action_id === 'package_supplemental_install' && a.semantic === 'install_supplemental',
    ),
  );

  // Dry-run preview returns download plan without mutating disk
  const preview = await callRpc('app.action.execute', {
    action_id: 'package_supplemental_install',
    dry_run: true,
    payload: { package_id: 'demo-assets', profile_id: 'studio-pack' },
  });
  assert.equal(preview.status, 'preview');
  assert.equal(preview.app_action_execution.result.download_plan[0].download_bytes, 144_365_247);

  // Confirmed install runs handler and flips projection to installed
  const executed = await callRpc('app.action.execute', {
    action_id: 'package_supplemental_install',
    payload: { package_id: 'demo-assets', profile_id: 'studio-pack', confirmed: true },
  });
  assert.equal(executed.status, 'executed');

  entries = await getEntries();
  assetsEntry = entries.find(e => e.package_id === 'demo-assets')!;
  assert.equal(assetsEntry.supplemental_profiles[0].installed, true);
  assert.equal(assetsEntry.supplemental_profiles[0].can_install, false);
  assert.equal(assetsEntry.supplemental_profiles[0].can_uninstall, true);
  assert.equal(assetsEntry.supplemental_installed_bytes, 144_365_247);
  assert.ok(
    assetsEntry.available_actions.some(
      (a: any) => a.action_id === 'package_supplemental_uninstall' && a.semantic === 'uninstall_supplemental',
    ),
  );

  // Confirmed uninstall removes offline pack while keeping catalog core installed
  const removed = await callRpc('app.action.execute', {
    action_id: 'package_supplemental_uninstall',
    payload: { package_id: 'demo-assets', profile_id: 'studio-pack', confirmed: true },
  });
  assert.equal(removed.status, 'executed');

  entries = await getEntries();
  assetsEntry = entries.find(e => e.package_id === 'demo-assets')!;
  assert.equal(assetsEntry.installed, true);
  assert.equal(assetsEntry.supplemental_profiles[0].installed, false);
  assert.equal(assetsEntry.supplemental_profiles[0].can_install, true);

  // External CLI install (writing cache marker directly) invalidates AppStateCache automatically
  const extPackDir = path.join(cacheRoot, 'demo-assets', 'offline', 'versions', 'ext');
  fs.mkdirSync(extPackDir, { recursive: true });
  fs.writeFileSync(
    path.join(cacheRoot, 'demo-assets', 'opl-supplemental-studio-pack.json'),
    JSON.stringify({
      schema_version: 'opl.supplemental_receipt.v1',
      package_id: 'demo-assets',
      profile_id: 'studio-pack',
      version: '0.3.0',
      installed: true,
      location: extPackDir,
      installed_bytes: 144_365_247,
    }),
  );
  entries = await getEntries();
  assetsEntry = entries.find(e => e.package_id === 'demo-assets')!;
  assert.equal(assetsEntry.supplemental_profiles[0].installed, true);
});
