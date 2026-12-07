import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { openSqliteStore } from '@opl/core';
import {
  collectEnabledAgyOverlay,
  createPackService,
  mirrorUserInstructionsToAgyHome,
  projectPackageToAgyCarrier,
  removeAgyCarrierProjection,
  type CodexCarrierRunner,
} from '../src/index.ts';

function createMockCodexRunner(marketplaceRoot: string): CodexCarrierRunner {
  let installed = false;
  return {
    async runCli(args) {
      if (args[0] === 'plugin' && args[1] === 'add') installed = true;
      if (args[0] === 'plugin' && args[1] === 'remove') installed = false;
      if (args[0] === 'plugin' && args[1] === 'marketplace' && args[2] === 'list') {
        return {
          status: 0,
          stdout: JSON.stringify({
            marketplaces: [{ name: 'opl-local', sourceType: 'local', marketplaceSource: marketplaceRoot }],
          }),
          stderr: '',
          error: null,
        };
      }
      return { status: 0, stdout: '{}', stderr: '', error: null };
    },
    async listPlugins() {
      const pluginDir = path.join(marketplaceRoot, 'plugins', 'demo-agent');
      return {
        marketplaces: [
          {
            name: 'opl-local',
            path: marketplaceRoot,
            plugins: installed
              ? [
                  {
                    id: 'demo-agent@opl-local',
                    name: 'demo-agent',
                    version: '1.0.0',
                    localVersion: '1.0.0',
                    installed: true,
                    enabled: true,
                    source: { type: 'local', path: pluginDir },
                    interface: null,
                    marketplaceName: 'opl-local',
                    marketplacePath: marketplaceRoot,
                  },
                ]
              : [],
          },
        ],
        marketplaceLoadErrors: [],
      };
    },
  };
}

test('PackService dual-carrier sync projects skills, MCP servers, and instruction mirrors to AGY carrier', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'opl-agy-sync-'));
  const stateDir = path.join(root, 'state');
  const marketplaceRoot = path.join(root, 'marketplace');
  const pkgSource = path.join(root, 'demo-agent');
  fs.mkdirSync(path.join(pkgSource, 'skills', 'demo-skill'), { recursive: true });
  fs.writeFileSync(
    path.join(pkgSource, 'skills', 'demo-skill', 'SKILL.md'),
    '---\nname: demo-skill\ndescription: Demo skill\n---\n# Demo Skill\n',
    'utf8',
  );
  fs.writeFileSync(path.join(pkgSource, 'mcp-entry.mjs'), 'console.log("ok");\n', 'utf8');
  fs.writeFileSync(
    path.join(pkgSource, 'opl-package.json'),
    JSON.stringify(
      {
        schema_version: 'opl.package.v2',
        identity: {
          id: 'demo-agent',
          version: '1.0.0',
          intent: 'agent',
          name: { 'zh-CN': '示例智能体', 'en-US': 'Demo Agent' },
          summary: { 'zh-CN': '双后端同步测试', 'en-US': 'Dual backend sync test' },
          publisher: 'one-person-lab',
        },
        provides: {
          skills: [{ id: 'demo-skill', path: 'skills/demo-skill', exposure: 'default' }],
          mcp_servers: [
            {
              id: 'demo_mcp',
              transport: 'stdio',
              command: 'node',
              args: ['${PLUGIN_ROOT}/mcp-entry.mjs'],
            },
          ],
        },
      },
      null,
      2,
    ),
    'utf8',
  );

  const db = openSqliteStore(path.join(stateDir, 'opl.db'));
  try {
    const pack = createPackService({
      db,
      stateDir,
      marketplaceRoot,
      codexRunner: createMockCodexRunner(marketplaceRoot),
    });

    const installed = await pack.install({
      source: { kind: 'local_dir', path: pkgSource },
    });
    assert.equal(installed.agy_sync?.synced, true);
    assert.ok(installed.agy_sync?.plugin_dir);
    assert.equal(
      fs.existsSync(path.join(installed.agy_sync.plugin_dir, '.agy-plugin', 'plugin.json')),
      true,
    );
    assert.equal(
      fs.existsSync(path.join(installed.agy_sync.plugin_dir, 'skills', 'demo-skill', 'SKILL.md')),
      true,
    );
    assert.equal(
      fs.existsSync(path.join(installed.agy_sync.plugin_dir, 'mcp.json')),
      true,
    );

    const overlay = collectEnabledAgyOverlay({ stateDir });
    assert.equal(overlay.skillDirs.length, 1);
    assert.ok('demo_mcp' in overlay.mcpServers);

    const agySettings = JSON.parse(fs.readFileSync(installed.agy_sync.settings_path, 'utf8'));
    assert.equal(Array.isArray(agySettings.skillDirs), true);
    assert.equal(agySettings.skillDirs.length, 1);
    assert.ok(agySettings.mcpServers?.demo_mcp);

    const mirror = mirrorUserInstructionsToAgyHome({
      content: '# User Global Rules\nAlways reply concisely.',
      stateDir,
    });
    assert.equal(
      fs.readFileSync(mirror.gemini_md_path, 'utf8'),
      '# User Global Rules\nAlways reply concisely.\n',
    );
    assert.equal(
      fs.readFileSync(mirror.agents_md_path, 'utf8'),
      '# User Global Rules\nAlways reply concisely.\n',
    );

    await pack.toggle({ packageId: 'demo-agent', enabled: false });
    const disabledOverlay = collectEnabledAgyOverlay({ stateDir });
    assert.equal(disabledOverlay.skillDirs.length, 0);
    assert.equal(Object.keys(disabledOverlay.mcpServers).length, 0);

    await pack.toggle({ packageId: 'demo-agent', enabled: true });
    assert.equal(collectEnabledAgyOverlay({ stateDir }).skillDirs.length, 1);

    await pack.uninstall({ packageId: 'demo-agent' });
    assert.equal(collectEnabledAgyOverlay({ stateDir }).skillDirs.length, 0);
  } finally {
    db.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('AGY user instruction mirroring preserves the managed baseline beside custom Codex instructions', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'opl-agy-instructions-'));
  try {
    const baseline = '# AGY Dispatch\nUse Antigravity task routing.\n';
    const custom = '# My Rules\nUse my preferred workflow.\n';
    const mirrored = mirrorUserInstructionsToAgyHome({ content: custom, agyBaselineContent: baseline, stateDir: root });
    const gemini = fs.readFileSync(mirrored.gemini_md_path, 'utf8');
    assert.ok(gemini.startsWith('<!-- OPL_FLOW_AGY_BASELINE_START -->\n# AGY Dispatch'));
    assert.ok(gemini.includes('<!-- OPL_FLOW_AGY_BASELINE_END -->\n\n## User Custom Instructions\n\n# My Rules'));
    assert.equal(fs.readFileSync(mirrored.agents_md_path, 'utf8'), custom);

    mirrorUserInstructionsToAgyHome({ content: baseline, agyBaselineContent: baseline, stateDir: root });
    assert.equal(
      fs.readFileSync(mirrored.gemini_md_path, 'utf8'),
      '<!-- OPL_FLOW_AGY_BASELINE_START -->\n# AGY Dispatch\nUse Antigravity task routing.\n<!-- OPL_FLOW_AGY_BASELINE_END -->\n',
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('Flow baseline projection installs builtin plugins, hooks, and settings overlay', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'opl-agy-baseline-'));
  try {
    const installPath = path.join(root, 'opl-flow');
    const write = (relative: string, content: string) => {
      const target = path.join(installPath, relative);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, content);
    };
    write('templates/antigravity/baseline-manifest.json', JSON.stringify({
      schema: 'opl_flow_antigravity_baseline.v1',
      plugins: [
        { id: 'codex-supervisor', bundled_path: 'assets/antigravity-plugins/codex-supervisor' },
        { id: 'agy-fast' },
      ],
    }));
    write('templates/antigravity/GEMINI.md', '<!-- OPL_FLOW_AGY_BASELINE_START -->\nAGY baseline\n<!-- OPL_FLOW_AGY_BASELINE_END -->\n');
    write('templates/antigravity/agy-fast-AGENTS.local.md', 'Fast rules\n');
    write('templates/antigravity/agy-pretool-guard.mjs', 'process.exit(0);\n');
    write('assets/antigravity-plugins/codex-supervisor/skills/supervisor/SKILL.md', '---\nname: supervisor\ndescription: test\n---\n');
    write('assets/antigravity-plugins/codex-supervisor/hooks/codex-hook.mjs', 'process.exit(0);\n');
    write('assets/antigravity-plugins/agy-fast/dist/session-start.mjs', 'process.exit(0);\n');
    write('assets/antigravity-plugins/agy-fast/mcp_config.json', JSON.stringify({
      mcpServers: { agy_fast: { command: 'node', args: ['${PLUGIN_ROOT}/server.mjs'], tools: { fast_run_checks: { eager: true } } } },
    }));
    write('assets/antigravity-plugins/agy-fast/server.mjs', 'process.exit(0);\n');

    const result = projectPackageToAgyCarrier({
      installPath,
      stateDir: path.join(root, 'state'),
      manifest: {
        schema_version: 'opl.package.v2',
        identity: {
          id: 'opl-flow', version: '1.0.0', intent: 'extension',
          name: { 'en-US': 'OPL Flow' }, summary: { 'en-US': 'Flow' }, publisher: 'one-person-lab',
        },
        host_hints: { agy: { sync_enabled: true } },
        provides: { skills: [], mcp_servers: [] },
      } as any,
    });
    assert.equal(fs.readFileSync(result.carrier_paths.gemini_instructions_md, 'utf8').includes('AGY baseline'), true);
    assert.equal(fs.existsSync(path.join(result.carrier_paths.builtin_plugins_dir, 'codex-supervisor', 'hooks', 'codex-hook.mjs')), true);
    assert.equal(fs.readFileSync(path.join(result.carrier_paths.builtin_plugins_dir, 'agy-fast', 'rules', 'AGENTS.local.md'), 'utf8'), 'Fast rules\n');
    assert.equal(fs.existsSync(path.join(result.carrier_paths.agy_home, 'config', 'scripts', 'agy-pretool-guard.mjs')), true);
    const hooks = JSON.parse(fs.readFileSync(result.carrier_paths.hooks_json, 'utf8'));
    assert.deepEqual(hooks.hooks.map((hook: { name: string }) => hook.name).sort(), [
      'agy-env-pretool-guard', 'agy-fast-snapshot', 'codex-supervisor-notifications',
    ]);
    const overlay = collectEnabledAgyOverlay({ stateDir: path.join(root, 'state') });
    assert.equal(overlay.skillDirs.some((dir) => dir.endsWith('/codex-supervisor/skills')), true);
    assert.deepEqual(overlay.mcpServers.agy_fast?.args, [
      path.join(result.carrier_paths.builtin_plugins_dir, 'agy-fast', 'server.mjs'),
    ]);
    assert.deepEqual(overlay.mcpServers.agy_fast?.tools, { fast_run_checks: { eager: true } });
    const settings = JSON.parse(fs.readFileSync(result.carrier_paths.settings_json, 'utf8'));
    assert.deepEqual(settings.hooks, hooks);
    removeAgyCarrierProjection({ packageId: 'opl-flow', stateDir: path.join(root, 'state') });
    assert.equal(fs.existsSync(path.join(result.carrier_paths.builtin_plugins_dir, 'agy-fast')), false);
    assert.equal(JSON.parse(fs.readFileSync(result.carrier_paths.settings_json, 'utf8')).hooks.hooks.length, 0);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
