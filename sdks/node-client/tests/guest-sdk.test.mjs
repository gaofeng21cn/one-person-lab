import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  actionResponseEnvelope,
  atomicWriteJson,
  isWithinDirectory,
  readContainedJson,
  readyEnvelope,
  resolveContainedPath,
  resolveWorkspaceRoot,
  sha256Bytes,
  unavailableEnvelope,
} from '../src/index.mjs';

test('@opl/guest-sdk enforces workspace containment, symlink escape protection, and atomic JSON IO', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'opl-guest-sdk-'));
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'opl-guest-sdk-outside-'));
  t.after(() => {
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(outside, { recursive: true, force: true });
  });

  const written = atomicWriteJson(path.join(root, 'nested', 'state.json'), { ok: true, count: 3 }, { rootDir: root });
  assert.equal(isWithinDirectory(fs.realpathSync(root), written), true);
  assert.deepEqual(readContainedJson(root, 'nested/state.json'), { ok: true, count: 3 });

  assert.equal(resolveContainedPath(root, '../outside/secret.json'), null);
  fs.writeFileSync(path.join(outside, 'secret.json'), '{"secret":true}\n');
  fs.symlinkSync(path.join(outside, 'secret.json'), path.join(root, 'escape-link.json'));
  assert.equal(readContainedJson(root, 'escape-link.json'), null);

  // Nested non-existent paths under a symlinked directory must also be rejected
  fs.symlinkSync(outside, path.join(root, 'escape-dir'));
  assert.equal(resolveContainedPath(root, 'escape-dir/deep/sub/out.json', { mustExist: false }), null);
  assert.throws(
    () => atomicWriteJson(path.join(root, 'escape-dir', 'deep', 'sub', 'out.json'), { escaped: true }, { rootDir: root }),
    /escapes workspace root/,
  );
  assert.equal(fs.existsSync(path.join(outside, 'deep')), false);

  assert.throws(() => atomicWriteJson(path.join(outside, 'bad.json'), { bad: true }, { rootDir: root }));

  const wsResolved = resolveWorkspaceRoot({ workspace_path: root });
  assert.equal(wsResolved.ok, true);
  assert.match(sha256Bytes('hello'), /^sha256:[a-f0-9]{64}$/);
  assert.equal(readyEnvelope({ packageId: 'demo', data: { items: [] } }).status, 'ready');
  assert.equal(unavailableEnvelope({ packageId: 'demo', reason: 'missing' }).status, 'unavailable');
  assert.equal(actionResponseEnvelope({ packageId: 'demo', ref: 'demo#act', result: { done: true } }).ok, true);
});

test('@opl/guest-sdk runContributionCli handles large piped stdin payloads (>64KB)', () => {
  const sdkUrl = new URL('../src/index.mjs', import.meta.url).href;
  const largePad = 'x'.repeat(96 * 1024);
  const res = spawnSync(
    process.execPath,
    [
      '--input-type=module',
      '-e',
      `import { runContributionCli, readyEnvelope } from ${JSON.stringify(sdkUrl)};
       await runContributionCli('demo', (req) => readyEnvelope({ packageId: 'demo', data: { len: req.pad.length } }));`,
    ],
    {
      input: JSON.stringify({ pad: largePad }),
      encoding: 'utf8',
    },
  );
  assert.equal(res.status, 0);
  const parsed = JSON.parse(res.stdout.trim());
  assert.equal(parsed.status, 'ready');
  assert.equal(parsed.data.len, largePad.length);
});
