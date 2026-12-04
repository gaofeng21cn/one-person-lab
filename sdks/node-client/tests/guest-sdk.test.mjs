import assert from 'node:assert/strict';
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

  assert.throws(() => atomicWriteJson(path.join(outside, 'bad.json'), { bad: true }, { rootDir: root }));

  const wsResolved = resolveWorkspaceRoot({ workspace_path: root });
  assert.equal(wsResolved.ok, true);
  assert.match(sha256Bytes('hello'), /^sha256:[a-f0-9]{64}$/);
  assert.equal(readyEnvelope({ packageId: 'demo', data: { items: [] } }).status, 'ready');
  assert.equal(unavailableEnvelope({ packageId: 'demo', reason: 'missing' }).status, 'unavailable');
  assert.equal(actionResponseEnvelope({ packageId: 'demo', ref: 'demo#act', result: { done: true } }).ok, true);
});
