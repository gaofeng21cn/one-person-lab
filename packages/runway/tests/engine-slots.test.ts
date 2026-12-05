import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  acquireEngineLease,
  gcEngineSlots,
  inspectEngineSlots,
  recordEngineLaunchFailure,
  stageAndActivateEngineSlot,
} from '../src/index.ts';

function createFakeEngineSource(root: string, version: string): string {
  const dir = path.join(root, `stage-${version}-${Math.random().toString(36).slice(2, 7)}`);
  const binDir = path.join(dir, 'bin');
  fs.mkdirSync(binDir, { recursive: true });
  const binPath = path.join(binDir, 'agy');
  fs.writeFileSync(binPath, `#!/bin/sh\necho "${version}"\n`, { mode: 0o755 });
  return dir;
}

test('engine slots preserve active leased versions during hot switch, run 2-generation GC, and auto-rollback after 2 fast launch failures', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'opl-engine-slots-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const runtimeRoot = path.join(root, 'runtime');

  // 1. Activate v1.5.17
  const r1 = await stageAndActivateEngineSlot({
    runtimeRoot,
    engineId: 'agy',
    version: '1.5.17',
    sourceDir: createFakeEngineSource(root, '1.5.17'),
    binaryRelPath: 'bin/agy',
    source: 'bundled_seed',
  });
  assert.equal(r1.version, '1.5.17');
  assert.equal(r1.previousVersion, null);

  // Hold a live PID lease on v1.5.17 (simulating a long-running conversation)
  const leaseV1 = await acquireEngineLease({
    runtimeRoot,
    engineId: 'agy',
    version: '1.5.17',
    pid: process.pid,
  });

  // 2. Hot-upgrade to v1.5.20 then v1.5.24 while v1.5.17 is still leased
  await stageAndActivateEngineSlot({
    runtimeRoot,
    engineId: 'agy',
    version: '1.5.20',
    sourceDir: createFakeEngineSource(root, '1.5.20'),
    binaryRelPath: 'bin/agy',
    source: 'mirror',
  });
  await stageAndActivateEngineSlot({
    runtimeRoot,
    engineId: 'agy',
    version: '1.5.24',
    sourceDir: createFakeEngineSource(root, '1.5.24'),
    binaryRelPath: 'bin/agy',
    source: 'mirror',
  });

  // v1.5.17 MUST be retained despite being 2 generations old because its lease is active!
  const midInspect = await inspectEngineSlots({ runtimeRoot, engineId: 'agy' });
  assert.equal(midInspect.current_version, '1.5.24');
  assert.equal(midInspect.previous_version, '1.5.20');
  assert.deepEqual(midInspect.installed_versions, ['1.5.17', '1.5.20', '1.5.24']);

  // 3. Release lease on v1.5.17 -> GC removes v1.5.17 while retaining current (1.5.24) and previous (1.5.20)
  await leaseV1.release();
  const gc = await gcEngineSlots(runtimeRoot, 'agy');
  assert.deepEqual(gc.removed, ['1.5.17']);
  assert.deepEqual(gc.retained.sort(), ['1.5.20', '1.5.24']);

  // 4. Two fast launch failures (< 10s) on v1.5.24 trigger quarantine + automatic rollback to v1.5.20!
  const f1 = await recordEngineLaunchFailure({
    runtimeRoot,
    engineId: 'agy',
    version: '1.5.24',
    elapsedMs: 420,
  });
  assert.equal(f1.quarantined, false);
  assert.equal(f1.rolledBack, false);

  const f2 = await recordEngineLaunchFailure({
    runtimeRoot,
    engineId: 'agy',
    version: '1.5.24',
    elapsedMs: 380,
  });
  assert.equal(f2.quarantined, true);
  assert.equal(f2.rolledBack, true);
  assert.equal(f2.activeVersion, '1.5.20');

  const afterRollback = await inspectEngineSlots({ runtimeRoot, engineId: 'agy' });
  assert.equal(afterRollback.current_version, '1.5.20');
  assert.deepEqual(afterRollback.quarantined_versions, ['1.5.24']);
});
