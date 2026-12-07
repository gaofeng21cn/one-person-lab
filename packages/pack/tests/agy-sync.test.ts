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
    assert.equal(fs.existsSync(mirror.gemini_md_path), false);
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

test('AGY baseline refresh preserves custom AGY instructions across Codex saves', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'opl-agy-instructions-'));
  try {
    const baseline = '# AGY Dispatch\nUse Antigravity task routing.\n';
    const custom = '# My Rules\nUse my preferred workflow.\n';
    const options = { content: 'Codex rules', stateDir: root };
    const mirrored = mirrorUserInstructionsToAgyHome(options);
    fs.writeFileSync(mirrored.gemini_md_path, custom);
    mirrorUserInstructionsToAgyHome({ ...options, agyBaselineContent: baseline });
    const gemini = fs.readFileSync(mirrored.gemini_md_path, 'utf8');
    assert.equal(gemini,
      '<!-- OPL_FLOW_AGY_BASELINE_START -->\n' + baseline + '<!-- OPL_FLOW_AGY_BASELINE_END -->\n'
      + '\n## User Custom Instructions\n\n' + custom);
    mirrorUserInstructionsToAgyHome({ ...options, content: 'New Codex rules' });
    assert.equal(fs.readFileSync(mirrored.gemini_md_path, 'utf8'), gemini);
    assert.equal(fs.readFileSync(mirrored.agents_md_path, 'utf8'), 'New Codex rules\n');

    const nextBaseline = baseline.replace('Dispatch', 'Updated Dispatch');
    mirrorUserInstructionsToAgyHome({ ...options, agyBaselineContent: nextBaseline });
    assert.equal(fs.readFileSync(mirrored.gemini_md_path, 'utf8'), gemini.replace(baseline, nextBaseline));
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
      skills: [{ id: 'impeccable', source: 'external_owner_or_shared_agents_dir', shared_agents_rel: '.agents/skills/impeccable' }],
      plugins: [
        { id: 'codex-supervisor', bundled_path: 'assets/antigravity-plugins/codex-supervisor' },
        { id: 'agy-fast' },
      ],
    }));
    write('templates/antigravity/GEMINI.md', '<!-- OPL_FLOW_AGY_BASELINE_START -->\nAGY baseline\n<!-- OPL_FLOW_AGY_BASELINE_END -->\n');
    write('templates/antigravity/agy-pretool-guard.mjs', 'process.exit(0);\n');
    write('assets/antigravity-plugins/codex-supervisor/skills/supervisor/SKILL.md', '---\nname: supervisor\ndescription: test\n---\n');
    write('assets/antigravity-plugins/codex-supervisor/hooks/codex-hook.mjs', 'process.exit(0);\n');
    write('assets/antigravity-plugins/agy-fast/dist/session-start.mjs', 'process.exit(0);\n');
    write('assets/antigravity-plugins/agy-fast/mcp_config.json', JSON.stringify({
      mcpServers: { agy_fast: { command: 'node', args: ['${PLUGIN_ROOT}/server.mjs'], tools: { fast_run_checks: { eager: true } } } },
    }));
    write('assets/antigravity-plugins/agy-fast/server.mjs', 'process.exit(0);\n');

    const stateDir = path.join(root, 'state');
    const homeDir = path.join(root, 'home');
    const sharedSkill = path.join(homeDir, '.agents', 'skills', 'impeccable');
    fs.mkdirSync(sharedSkill, { recursive: true });
    fs.writeFileSync(path.join(sharedSkill, 'SKILL.md'), 'Shared design skill.\n');
    const staleLocalRules = path.join(stateDir, 'carriers', 'agy-home', 'config', 'plugins', 'agy-fast', 'rules', 'AGENTS.local.md');
    fs.mkdirSync(path.dirname(staleLocalRules), { recursive: true });
    fs.writeFileSync(staleLocalRules, 'Retired local rules\n');
    const geminiPath = path.join(stateDir, 'carriers', 'agy-home', 'GEMINI.md');
    fs.mkdirSync(path.dirname(geminiPath), { recursive: true });
    fs.writeFileSync(geminiPath, 'Custom AGY rules.\n');
    const projection = {
      installPath,
      stateDir,
      env: { HOME: homeDir },
      manifest: {
        schema_version: 'opl.package.v2',
        identity: {
          id: 'opl-flow', version: '1.0.0', intent: 'extension',
          name: { 'en-US': 'OPL Flow' }, summary: { 'en-US': 'Flow' }, publisher: 'one-person-lab',
        },
        host_hints: { agy: { sync_enabled: true } },
        provides: { skills: [], mcp_servers: [] },
      } as any,
    };
    const result = projectPackageToAgyCarrier(projection);
    const gemini = fs.readFileSync(geminiPath, 'utf8');
    assert.equal(fs.readFileSync(path.join(result.carrier_paths.agy_home, 'config', 'skills', 'impeccable', 'SKILL.md'), 'utf8'),
      'Shared design skill.\n');
    assert.equal(gemini, '<!-- OPL_FLOW_AGY_BASELINE_START -->\nAGY baseline\n<!-- OPL_FLOW_AGY_BASELINE_END -->\n'
      + '\n## User Custom Instructions\n\nCustom AGY rules.\n');
    write('profile/manifest.json', JSON.stringify({
      schema: 'opl_flow_profile_manifest.v2',
      runtime_profile: { path: 'templates/AGENTS.md' },
      antigravity_profile: { path: 'templates/selected.md' },
    }));
    write('templates/AGENTS.md', 'Codex baseline.\n');
    write('templates/selected.md', 'Updated AGY baseline.\n');
    projectPackageToAgyCarrier(projection);
    assert.equal(fs.readFileSync(geminiPath, 'utf8'), gemini.replace('AGY baseline', 'Updated AGY baseline.'));
    fs.writeFileSync(geminiPath, 'Codex baseline.\n');
    projectPackageToAgyCarrier(projection);
    assert.equal(fs.readFileSync(geminiPath, 'utf8'),
      '<!-- OPL_FLOW_AGY_BASELINE_START -->\nUpdated AGY baseline.\n<!-- OPL_FLOW_AGY_BASELINE_END -->\n');

    assert.equal(fs.existsSync(path.join(result.carrier_paths.builtin_plugins_dir, 'codex-supervisor', 'hooks', 'codex-hook.mjs')), true);
    assert.equal(fs.existsSync(path.join(result.carrier_paths.builtin_plugins_dir, 'agy-fast', 'rules', 'AGENTS.local.md')), false);
    assert.equal(fs.existsSync(path.join(result.carrier_paths.agy_home, 'config', 'scripts', 'agy-pretool-guard.mjs')), true);
    const hooks = JSON.parse(fs.readFileSync(result.carrier_paths.hooks_json, 'utf8'));
    assert.deepEqual(Object.keys(hooks).sort(), [
      'agy-env-pretool-guard', 'agy-fast-snapshot', 'codex-supervisor-notifications',
    ]);
    assert.match(hooks['agy-env-pretool-guard'].PreToolUse[0].hooks[0].command, /agy-pretool-guard\.mjs/);
    const overlay = collectEnabledAgyOverlay({ stateDir });
    assert.equal(overlay.skillDirs.some((dir) => dir.endsWith('/codex-supervisor/skills')), true);
    assert.deepEqual(overlay.mcpServers.agy_fast?.args, [
      path.join(result.carrier_paths.builtin_plugins_dir, 'agy-fast', 'server.mjs'),
    ]);
    assert.deepEqual(overlay.mcpServers.agy_fast?.tools, { fast_run_checks: { eager: true } });
    const settings = JSON.parse(fs.readFileSync(result.carrier_paths.settings_json, 'utf8'));
    assert.deepEqual(settings.hooks, hooks);
    removeAgyCarrierProjection({ packageId: 'opl-flow', stateDir: path.join(root, 'state') });
    assert.equal(fs.existsSync(path.join(result.carrier_paths.builtin_plugins_dir, 'agy-fast')), false);
    assert.deepEqual(JSON.parse(fs.readFileSync(result.carrier_paths.settings_json, 'utf8')).hooks, {});
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
