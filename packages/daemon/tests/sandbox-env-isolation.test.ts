import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import nodeTest from 'node:test';
import { CAN_BIND_UNIX_SOCKET } from '../../core/tests/helpers/socket-capability.ts';
const test: typeof nodeTest = CAN_BIND_UNIX_SOCKET ? nodeTest : Object.assign(((...args: Parameters<typeof nodeTest>) => (nodeTest.skip as any)(...args)) as any, nodeTest);
import { createDaemonSandbox } from './helpers/sandbox.ts';

const MANAGED_ENV = [
  'OPL_HOME',
  'OPL_STATE_DIR',
  'OPL_CODEX_MARKETPLACE_DIR',
  'OPL_CONFIG_DIR',
  'CODEX_HOME',
] as const;

function writeLinkedPackage(root: string): string {
  const pkgDir = path.join(root, 'env-agent');
  const skillDir = path.join(pkgDir, 'skills', 'env-agent');
  fs.mkdirSync(skillDir, { recursive: true });
  fs.writeFileSync(
    path.join(skillDir, 'SKILL.md'),
    ['---', 'name: env-agent', 'description: Sandbox environment isolation fixture.', '---', '', '# Env agent', ''].join('\n'),
    'utf8',
  );
  fs.writeFileSync(
    path.join(pkgDir, 'opl-package.json'),
    JSON.stringify({
      schema_version: 'opl.package.v2',
      identity: {
        id: 'env-agent',
        version: '1.0.0',
        intent: 'agent',
        name: { 'en-US': 'Env agent', 'zh-CN': 'Env agent' },
        summary: { 'en-US': 'Sandbox env fixture', 'zh-CN': 'Sandbox env fixture' },
        publisher: 'opl',
      },
      provides: {
        skills: [{ id: 'env-agent', path: './skills/env-agent', exposure: 'default' }],
      },
    }, null, 2),
    'utf8',
  );
  return pkgDir;
}

test('an external OPL_CODEX_MARKETPLACE_DIR never receives fixture projections', async () => {
  const externalRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'opl-external-env-'));
  const externalMarketplace = path.join(externalRoot, 'marketplace');
  const externalHome = path.join(externalRoot, 'home');
  const externalState = path.join(externalRoot, 'state');
  fs.mkdirSync(externalMarketplace, { recursive: true });
  fs.mkdirSync(externalHome, { recursive: true });
  fs.mkdirSync(externalState, { recursive: true });

  const original = new Map<string, string | undefined>(MANAGED_ENV.map((key) => [key, process.env[key]]));
  // Simulate the host shell that exported the real deployment paths.
  process.env.OPL_CODEX_MARKETPLACE_DIR = externalMarketplace;
  process.env.OPL_HOME = externalHome;
  process.env.OPL_STATE_DIR = externalState;

  const sb = createDaemonSandbox();
  const pkgDir = writeLinkedPackage(sb.workspaceDir);
  try {
    await sb.startInProcess();

    const linked = await sb.spawnCli(['pack', 'link', pkgDir]);
    assert.equal(linked.code, 0, `pack link failed:\n${linked.stdout}\n${linked.stderr}`);

    // The externally exported marketplace must remain untouched. Check this
    // first: an unfixed helper projects the fixture here instead of the sandbox.
    assert.deepEqual(fs.readdirSync(externalMarketplace), []);
    assert.equal(fs.existsSync(path.join(externalState, 'carriers')), false);

    // The in-process daemon reads process.env; it must see the sandbox paths,
    // not the host's exported deployment paths. Assert after the projection so
    // a pre-fix run also demonstrates where the fixture bytes actually landed.
    assert.equal(process.env.OPL_CODEX_MARKETPLACE_DIR, sb.marketplaceDir);
    assert.equal(process.env.OPL_HOME, sb.oplHome);
    assert.equal(process.env.OPL_STATE_DIR, sb.stateDir);

    const projected = path.join(sb.marketplaceDir, 'plugins', 'env-agent', '.codex-plugin', 'plugin.json');
    assert.equal(fs.existsSync(projected), true, 'Expected the projection inside the sandbox marketplace');
  } finally {
    await sb.cleanup();
    // cleanup restores the values the sandbox captured at creation.
    assert.equal(process.env.OPL_CODEX_MARKETPLACE_DIR, externalMarketplace);
    for (const [key, value] of original) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    fs.rmSync(externalRoot, { recursive: true, force: true });
  }
});
