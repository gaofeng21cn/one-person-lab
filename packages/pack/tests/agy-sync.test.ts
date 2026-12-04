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
