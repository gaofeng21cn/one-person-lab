import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { openSqliteStore } from '@opl/core';
import { AntigravityExecutorAdapter } from '../src/executors/antigravity/adapter.ts';
import { ensureRunwaySchema } from '../src/migrations.ts';

test('SE-004: ensureRunwaySchema creates idx_attempts_reviewed_attempt for self-referencing FK', () => {
  const db = openSqliteStore(':memory:');
  try {
    ensureRunwaySchema(db);
    const plan = db
      .prepare('EXPLAIN QUERY PLAN SELECT * FROM attempts WHERE reviewed_attempt_id = ?')
      .all('att-1') as Array<{ detail: string }>;
    assert.ok(
      plan.some((r) => r.detail.includes('idx_attempts_reviewed_attempt')),
      `Expected idx_attempts_reviewed_attempt in query plan: ${JSON.stringify(plan)}`,
    );
  } finally {
    db.close();
  }
});

test('SE-010: AntigravityExecutorAdapter.healthCheck is non-blocking, deduplicates single-flight calls, and caches for TTL', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-se010-'));
  try {
    const countFile = path.join(tmpDir, 'invocations.log');
    const stubBin = path.join(tmpDir, 'agy');
    fs.writeFileSync(
      stubBin,
      `#!/bin/sh
echo "$1" >> "${countFile}"
sleep 0.18
if [ "$1" = "--version" ]; then
  echo "agy 1.4.2"
  exit 0
fi
if [ "$1" = "models" ]; then
  echo "gemini-2.5-pro"
  exit 0
fi
exit 1
`,
      { mode: 0o755 },
    );

    const adapter = new AntigravityExecutorAdapter({
      binaryPath: stubBin,
      healthCacheTtlMs: 5_000,
    });

    let ticks = 0;
    const timer = setInterval(() => {
      ticks += 1;
    }, 25);

    const [first, second] = await Promise.all([adapter.healthCheck(), adapter.healthCheck()]);
    clearInterval(timer);

    assert.equal(first.available, true);
    assert.equal(first.version, 'agy 1.4.2');
    assert.deepEqual(second, first);
    assert.ok(ticks >= 3, `Event loop must not block during healthCheck; ticks=${ticks}`);

    const cached = await adapter.healthCheck();
    assert.deepEqual(cached, first);

    const lines = fs.readFileSync(countFile, 'utf8').trim().split('\n');
    assert.equal(lines.length, 2, `Expected single-flight + TTL cache (2 invocations total), got ${lines.length}`);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
