import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { runV2ImportGuard } from '../../../scripts/check-v2-import-guard.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');

function makeTempFixture(files: Record<string, string>): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'connect-v2-guard-'));
  for (const [relPath, content] of Object.entries(files)) {
    const absPath = path.join(root, relPath);
    fs.mkdirSync(path.dirname(absPath), { recursive: true });
    fs.writeFileSync(absPath, content, 'utf8');
  }
  return root;
}

test('v2:guard passes on opl-v2 worktree with @opl/connect registered in DAG', () => {
  const report = runV2ImportGuard({ rootDir: REPO_ROOT });
  assert.equal(report.ok, true, JSON.stringify(report.violations, null, 2));
  for (const pkg of ['connect', 'core', 'ledger']) {
    assert.ok(report.packagesChecked.includes(pkg), `Missing ${pkg} in packagesChecked`);
  }
  assert.ok(report.dagEdges.includes('connect -> core'));
  assert.ok(report.dagEdges.includes('connect -> ledger'));
  assert.deepEqual(report.violations, []);
});

test('packages/connect/src contains zero Cordis, legacy src/, or hardcoded domain package IDs', () => {
  const connectSrcDir = path.join(REPO_ROOT, 'packages', 'connect', 'src');
  const forbiddenPatterns = [
    /@deepseek-ai\/cordis/,
    /@temporalio\//,
    /canonical_codex_app_server/,
    /opl-channel-weixin/,
    /opl-relay/,
    /opl-framework/,
    /codex:selected_provider/,
    /env:[A-Z_]/,
  ];
  const stack = [connectSrcDir];
  while (stack.length > 0) {
    const dir = stack.pop()!;
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        stack.push(full);
      } else if (entry.isFile() && full.endsWith('.ts')) {
        const text = fs.readFileSync(full, 'utf8');
        for (const pat of forbiddenPatterns) {
          assert.equal(pat.test(text), false, `Forbidden pattern ${pat} found in ${full}`);
        }
      }
    }
  }
});

test('compiled dist/ ESM entrypoints resolve cleanly for @opl/connect', async () => {
  const distIndex = path.join(REPO_ROOT, 'packages', 'connect', 'dist', 'index.js');
  const distDts = path.join(REPO_ROOT, 'packages', 'connect', 'dist', 'index.d.ts');
  assert.equal(fs.existsSync(distIndex), true);
  assert.equal(fs.existsSync(distDts), true);

  const mod = (await import('@opl/connect')) as Record<string, unknown>;
  assert.equal(typeof mod.createConnectService, 'function');
  assert.equal(typeof mod.EncryptedFileSecretVault, 'function');
  assert.equal(mod.ChannelProviderHost, undefined);
});

test('v2:guard rejects script imports of workspace package internals', t => {
  const fixture = makeTempFixture({
    'scripts/direct.mjs': "import { read } from '../packages/pack/src/read.ts';",
    'scripts/nested/lazy.ts': "export const load = () => import('../../packages/core/src/paths.ts');",
    'scripts/public.js': "export { read } from '@opl/pack';",
  });
  t.after(() => fs.rmSync(fixture, { recursive: true, force: true }));
  const violations = runV2ImportGuard({ rootDir: fixture }).violations
    .filter(violation => violation.rule === 'script-package-internal-import');
  assert.deepEqual(violations.map(violation => violation.file), ['scripts/direct.mjs', 'scripts/nested/lazy.ts']);
});

test('v2:guard checks module references in TypeScript syntax', t => {
  const fixture = makeTempFixture({
    'packages/connect/package.json': JSON.stringify({ name: '@opl/connect' }),
    'packages/connect/src/index.ts': [
      "// import '@opl/runway';",
      `const re = /['"]/g;`,
      "export type Forbidden = import('@opl/runway').Service;",
      "export * from '@opl/runway';",
      "export const load = () => import(`@opl/runway`);",
      "export const lookup = (moduleName: string) => import(moduleName);",
      "export const commonjs = () => require('@opl/runway');",
      "import common = require('@opl/runway');",
    ].join('\n'),
  });
  t.after(() => fs.rmSync(fixture, { recursive: true, force: true }));
  const { violations } = runV2ImportGuard({ rootDir: fixture });
  assert.deepEqual(violations.map(({ rule, line }) => [rule, line]),
    [3, 4, 5, 7, 8].map(line => ['dag-violation-import', line]));
});
