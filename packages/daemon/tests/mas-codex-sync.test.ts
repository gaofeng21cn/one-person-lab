import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, it as _node_it } from 'node:test';
import { CAN_BIND_UNIX_SOCKET } from '../../core/tests/helpers/socket-capability.ts';
const it: typeof _node_it = CAN_BIND_UNIX_SOCKET ? _node_it : Object.assign(((...args: any[]) => (_node_it.skip as any)(...args)) as any, _node_it);
import { createDaemonSandbox, type DaemonSandbox } from './helpers/sandbox.ts';

const SIBLING_MAS_DIR = path.resolve(import.meta.dirname, '../../../../med-autoscience');
const sandboxes: DaemonSandbox[] = [];

function resolveRealMasDir(): string | null {
  const override = process.env.OPL_TEST_REAL_MAS_DIR;
  if (override !== undefined) {
    const trimmed = override.trim();
    return trimmed ? trimmed : null;
  }
  return fs.existsSync(SIBLING_MAS_DIR) ? SIBLING_MAS_DIR : null;
}

function trackSandbox(): DaemonSandbox {
  const sb = createDaemonSandbox();
  sandboxes.push(sb);
  return sb;
}

function createSyntheticMasV2Fixture(dstRoot: string): void {
  fs.mkdirSync(path.join(dstRoot, 'skills', 'med-autoscience'), { recursive: true });
  fs.mkdirSync(path.join(dstRoot, 'assets', 'branding'), { recursive: true });
  fs.mkdirSync(path.join(dstRoot, 'agent', 'stages'), { recursive: true });
  fs.mkdirSync(path.join(dstRoot, 'bin'), { recursive: true });

  fs.writeFileSync(
    path.join(dstRoot, 'skills', 'med-autoscience', 'SKILL.md'),
    [
      '---',
      'name: med-autoscience',
      'description: Synthetic MedAutoScience skill for Wave 1 Gate 1 CI verification.',
      '---',
      '',
      '# MedAutoScience',
      '',
      'Canonical OPL Agent id is `mas`.',
      '',
    ].join('\n'),
    'utf8',
  );

  // Minimal valid 8-byte PNG signature + IHDR chunk bytes
  fs.writeFileSync(
    path.join(dstRoot, 'assets', 'branding', 'medautoscience-logo.png'),
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
  );

  fs.writeFileSync(
    path.join(dstRoot, 'agent', 'stages', 'manifest.json'),
    JSON.stringify({ stages: ['direction_and_route_selection', 'baseline_and_evidence_setup'] }, null, 2),
    'utf8',
  );

  fs.writeFileSync(
    path.join(dstRoot, 'bin', 'mas-app-contribution'),
    '#!/usr/bin/env sh\necho \'{}\'\n',
    { mode: 0o755 },
  );

  fs.writeFileSync(
    path.join(dstRoot, 'opl-package.json'),
    JSON.stringify(
      {
        schema_version: 'opl.package.v2',
        identity: {
          id: 'mas',
          version: '0.3.3',
          intent: 'agent',
          name: { 'zh-CN': 'Med Auto Science', 'en-US': 'Med Auto Science' },
          summary: {
            'zh-CN': '医学研究选题、文献分析、数据分析、论文写作、审稿、返修与投稿。',
            'en-US':
              'Medical research planning, literature review, data analysis, manuscript writing, peer review, revision, and submission.',
          },
          publisher: 'one-person-lab',
          icon: 'assets/branding/medautoscience-logo.png',
          default_prompts: [
            'Select the MAS Stage action for this research question.',
            'Review the available evidence and return the next owner route.',
            'Prepare a publication handoff with explicit quality debt and blockers.',
          ],
        },
        dependencies: {
          opl_base: '^2.0.0',
        },
        provides: {
          agent: { stages_ref: './agent/stages/manifest.json' },
          skills: [{ id: 'med-autoscience', path: './skills/med-autoscience', exposure: 'default' }],
          contribution_handler: { kind: 'cli', argv: ['./bin/mas-app-contribution'] },
        },
        host_hints: {
          codex: {
            sync_enabled: true,
            plugin_name: 'med-autoscience',
            category: 'Research',
            capabilities: ['Interactive', 'Write'],
          },
        },
      },
      null,
      2,
    ),
    'utf8',
  );
}

function copyMasIsolated(srcRoot: string, dstRoot: string): void {
  const skipNames = new Set(['.git', '.venv', '.ruff_cache', '.codegraph', 'outputs', 'tmp', '__pycache__']);
  function walk(curSrc: string, curDst: string, relBase = ''): void {
    fs.mkdirSync(curDst, { recursive: true });
    for (const ent of fs.readdirSync(curSrc, { withFileTypes: true })) {
      if (skipNames.has(ent.name)) continue;
      const rel = relBase ? `${relBase}/${ent.name}` : ent.name;
      // Omit external python/opl_framework symlink to keep temp sandbox isolated
      if (rel === 'src/opl_framework') continue;
      const s = path.join(curSrc, ent.name);
      const d = path.join(curDst, ent.name);
      if (ent.isSymbolicLink()) {
        const target = fs.readlinkSync(s);
        const resolved = path.resolve(path.dirname(s), target);
        if (resolved.startsWith(srcRoot)) {
          fs.symlinkSync(target, d);
        }
        continue;
      }
      if (ent.isDirectory()) {
        walk(s, d, rel);
      } else if (ent.isFile()) {
        fs.copyFileSync(s, d);
      }
    }
  }
  walk(srcRoot, dstRoot);
}

afterEach(async () => {
  while (sandboxes.length > 0) {
    await sandboxes.pop()!.cleanup();
  }
});

async function runGate1Flow(sb: DaemonSandbox, tmpMas: string): Promise<void> {
  // 1. Canonical v2 package has no plugins/ source mirror
  assert.equal(fs.existsSync(path.join(tmpMas, 'plugins')), false, 'Expected zero plugins/ mirror in v2 package');

  const v2Manifest = JSON.parse(fs.readFileSync(path.join(tmpMas, 'opl-package.json'), 'utf8')) as {
    schema_version: string;
    identity: { id: string; icon?: string; default_prompts?: string[] };
  };
  assert.equal(v2Manifest.schema_version, 'opl.package.v2');
  assert.equal(v2Manifest.identity.id, 'mas');
  assert.ok(Array.isArray(v2Manifest.identity.default_prompts) && v2Manifest.identity.default_prompts.length > 0);
  assert.equal(v2Manifest.identity.icon, 'assets/branding/medautoscience-logo.png');

  // 2. pack build creates deterministic opl-release.lock.json
  const built = await sb.spawnCli(['pack', 'build', tmpMas, '--json']);
  assert.equal(built.code, 0, `pack build failed:\n${built.stdout}\n${built.stderr}`);
  assert.equal(fs.existsSync(path.join(tmpMas, 'opl-release.lock.json')), true);

  // 3. pack link projects the manifest and cacheable Package files into OPL_HOME/carriers/codex-marketplace
  const linked = await sb.spawnCli(['pack', 'link', tmpMas, '--json']);
  assert.equal(linked.code, 0, `pack link failed:\n${linked.stdout}\n${linked.stderr}`);

  const pluginDir = path.join(sb.oplHome, 'carriers', 'codex-marketplace', 'plugins', 'med-autoscience');
  const pluginJsonPath = path.join(pluginDir, '.codex-plugin', 'plugin.json');
  assert.equal(fs.existsSync(pluginJsonPath), true, 'Expected .codex-plugin/plugin.json');
  const pluginJson = JSON.parse(fs.readFileSync(pluginJsonPath, 'utf8')) as {
    name: string;
    interface?: { logo?: string; defaultPrompt?: string[] };
  };
  assert.equal(pluginJson.name, 'med-autoscience');
  assert.ok(pluginJson.interface?.defaultPrompt && pluginJson.interface.defaultPrompt.length > 0);

  assert.ok(pluginJson.interface?.logo, 'Expected interface.logo in projected .codex-plugin/plugin.json');
  for (const relativePath of ['skills/med-autoscience/SKILL.md', pluginJson.interface.logo]) {
    const projected = path.join(pluginDir, relativePath);
    assert.equal(fs.realpathSync(projected), path.join(fs.realpathSync(pluginDir), relativePath));
    assert.deepEqual(fs.readFileSync(projected), fs.readFileSync(path.join(tmpMas, relativePath)));
  }

  // 4. pack sync codex verifies bidirectional codex app-server --stdio plugin/list readback
  const synced = await sb.spawnCli(['pack', 'sync', 'codex', '--json']);
  assert.equal(synced.code, 0, `pack sync codex failed:\n${synced.stdout}\n${synced.stderr}`);
  const syncBody = synced.json as { ok: boolean; synced: Array<{ package_id: string; verified_by_readback: boolean }> };
  assert.equal(syncBody.ok, true);
  assert.equal(
    syncBody.synced.some((s) => s.package_id === 'mas' && s.verified_by_readback === true),
    true,
  );

  // 5. pack unlink cleans marketplace while keeping tmpMas intact
  const unlinked = await sb.spawnCli(['pack', 'unlink', 'mas', '--json']);
  assert.equal(unlinked.code, 0, `pack unlink failed:\n${unlinked.stdout}\n${unlinked.stderr}`);
  assert.equal(fs.existsSync(pluginDir), false);
  assert.equal(fs.existsSync(path.join(tmpMas, 'opl-package.json')), true);
}

describe('Wave 1 Gate 1: MAS v2 build + link + codex plugin/list parity', () => {
  it('builds synthetic v2 MAS fixture, projects cacheable Codex plugin files, verifies plugin/list parity, and unlinks cleanly', async () => {
    const sb = trackSandbox();
    await sb.startInProcess();

    const tmpMas = path.join(sb.workspaceDir, 'med-autoscience');
    createSyntheticMasV2Fixture(tmpMas);
    await runGate1Flow(sb, tmpMas);
  });

  const realMasDir = resolveRealMasDir();
  if (realMasDir && fs.existsSync(path.join(realMasDir, 'opl-package.json'))) {
    it('builds isolated real v2 MAS checkout when present on disk, projects cacheable Codex plugin files, verifies plugin/list parity, and unlinks cleanly', async () => {
      const sb = trackSandbox();
      await sb.startInProcess();

      const tmpMas = path.join(sb.workspaceDir, 'med-autoscience');
      copyMasIsolated(realMasDir, tmpMas);
      await runGate1Flow(sb, tmpMas);
    });
  }
});
