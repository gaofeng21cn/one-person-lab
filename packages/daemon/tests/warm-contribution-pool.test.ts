import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { runCliEntrypoint, runEsmEntrypoint } from '../src/utils/subprocess-esm.ts';
import { disposeWarmContributionPools } from '../src/utils/warm-contribution-pool.ts';

test('warm Python pool isolates env across calls, recovers from crash, and disposes cleanly', {
  skip: process.platform === 'win32',
}, async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'opl-warm-py-'));
  t.after(async () => {
    await disposeWarmContributionPools();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const script = path.join(dir, 'handler.py');
  fs.writeFileSync(script, [
    'import json, os, sys',
    'req = json.load(sys.stdin)',
    'if req.get("crash"):',
    '    os._exit(1)',
    'print(json.dumps({"pid": os.getpid(), "ws": os.environ.get("OPL_PROFILE_WORKSPACE"), "extra": os.environ.get("TEMP_KEY"), "n": req.get("n")}))',
  ].join('\n'));

  const first = await runCliEntrypoint(dir, { argv: ['python3', './handler.py'] }, { n: 1 }, {
    env: { ...process.env, OPL_PROFILE_WORKSPACE: '/ws-a', TEMP_KEY: 'only-first' },
  }) as { pid: number; ws: string; extra: string; n: number };
  const second = await runCliEntrypoint(dir, { argv: ['python3', './handler.py'] }, { n: 2 }, {
    env: { ...process.env, OPL_PROFILE_WORKSPACE: '/ws-b' },
  }) as { pid: number; ws: string; extra: string | null; n: number };

  assert.equal(first.pid, second.pid, 'warm Python worker should be reused across requests');
  assert.equal(first.ws, '/ws-a');
  assert.equal(first.extra, 'only-first');
  assert.equal(second.ws, '/ws-b');
  assert.equal(second.extra, null, 'previous request env vars must not leak');

  // Crash falls back to single-shot (which returns non-zero exit) and pool recovers on next healthy call
  await assert.rejects(
    () => runCliEntrypoint(dir, { argv: ['python3', './handler.py'] }, { crash: true }, { env: process.env }),
    (err: unknown) => err instanceof Error && 'errorCode' in err && err.errorCode === 'ENTRYPOINT_FAILED',
  );
  const third = await runCliEntrypoint(dir, { argv: ['python3', './handler.py'] }, { n: 3 }, {
    env: { ...process.env, OPL_PROFILE_WORKSPACE: '/ws-c' },
  }) as { pid: number; ws: string; n: number };
  assert.equal(third.ws, '/ws-c');
  assert.notEqual(third.pid, first.pid, 'crashed worker must be replaced');
});

test('warm Node ESM pool isolates env, reloads on mtime/size change, and disposes cleanly', {
  skip: process.platform === 'win32',
}, async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'opl-warm-esm-'));
  t.after(async () => {
    await disposeWarmContributionPools();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const mod = path.join(dir, 'owner.mjs');
  fs.writeFileSync(mod, `
    export function handle(payload) {
      return { pid: process.pid, v: 1, ws: process.env.OPL_PROFILE_WORKSPACE ?? null, extra: process.env.TEMP_KEY ?? null, payload };
    }
  `);

  const r1 = await runEsmEntrypoint(dir, { module: './owner.mjs', export: 'handle' }, 'call', { x: 1 }, {
    env: { ...process.env, OPL_PROFILE_WORKSPACE: '/a', TEMP_KEY: 'secret' },
  }) as { pid: number; v: number; ws: string; extra: string | null };
  const r2 = await runEsmEntrypoint(dir, { module: './owner.mjs', export: 'handle' }, 'call', { x: 2 }, {
    env: { ...process.env, OPL_PROFILE_WORKSPACE: '/b' },
  }) as { pid: number; v: number; ws: string; extra: string | null };

  assert.equal(r1.pid, r2.pid);
  assert.equal(r1.extra, 'secret');
  assert.equal(r2.extra, null);
  assert.equal(r2.ws, '/b');

  fs.writeFileSync(mod, `
    export function handle(payload) {
      return { pid: process.pid, v: 2, ws: process.env.OPL_PROFILE_WORKSPACE ?? null, payload };
    }
  `);
  const r3 = await runEsmEntrypoint(dir, { module: './owner.mjs', export: 'handle' }, 'call', { x: 3 }, {
    env: { ...process.env, OPL_PROFILE_WORKSPACE: '/c' },
  }) as { pid: number; v: number; ws: string };
  assert.equal(r3.v, 2, 'updated module must reload via mtime/size query key');
  assert.equal(r3.ws, '/c');
});
