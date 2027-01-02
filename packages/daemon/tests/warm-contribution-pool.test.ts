import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { runCliEntrypoint, runEsmEntrypoint } from '../src/utils/subprocess-esm.ts';
import { disposeWarmContributionPools, runWarmEsmCall, runWarmPythonCli } from '../src/utils/warm-contribution-pool.ts';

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

test('warm Python pool isolates cross-subdir sys.modules and preserves logging.basicConfig / StreamHandler across 3 calls', {
  skip: process.platform === 'win32',
}, async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'opl-warm-py-iso-'));
  t.after(async () => {
    await disposeWarmContributionPools();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const subA = path.join(dir, 'sub_a');
  const subB = path.join(dir, 'sub_b');
  fs.mkdirSync(subA, { recursive: true });
  fs.mkdirSync(subB, { recursive: true });

  fs.writeFileSync(path.join(subA, 'helper.py'), 'VALUE = "from_sub_a"\n');
  fs.writeFileSync(path.join(subB, 'helper.py'), 'VALUE = "from_sub_b"\n');

  const runnerSource = [
    'import json, logging, os, sys',
    'import helper',
    'req = json.load(sys.stdin)',
    'logging.basicConfig(level=logging.INFO, format="BASIC:%(message)s")',
    'logging.info("call-%s", req.get("n"))',
    'custom_logger = logging.getLogger("custom.stream")',
    'custom_logger.setLevel(logging.INFO)',
    'custom_logger.propagate = False',
    'custom_logger.addHandler(logging.StreamHandler(sys.stderr))',
    'custom_logger.info("STREAM:%s", req.get("n"))',
    'print(json.dumps({"pid": os.getpid(), "val": helper.VALUE, "n": req.get("n")}))',
  ].join('\n');

  fs.writeFileSync(path.join(subA, 'handler.py'), runnerSource);
  fs.writeFileSync(path.join(subB, 'handler.py'), runnerSource);

  const a1 = await runWarmPythonCli('python3', ['./sub_a/handler.py'], {
    cwd: dir,
    stdinText: JSON.stringify({ n: 1 }),
    env: process.env,
    timeoutMs: 10_000,
  });
  assert.ok(a1);
  assert.equal(a1.exitCode, 0, a1.stderr);
  const a1Json = JSON.parse(a1.stdout.trim()) as { pid: number; val: string; n: number };
  assert.equal(a1Json.val, 'from_sub_a');
  assert.match(a1.stderr, /BASIC:call-1/);
  assert.match(a1.stderr, /STREAM:1/);

  // Different subdirectory script sharing cwd must NOT reuse sub_a's worker or helper module
  const b1 = await runWarmPythonCli('python3', ['./sub_b/handler.py'], {
    cwd: dir,
    stdinText: JSON.stringify({ n: 1 }),
    env: process.env,
    timeoutMs: 10_000,
  });
  assert.ok(b1);
  assert.equal(b1.exitCode, 0, b1.stderr);
  const b1Json = JSON.parse(b1.stdout.trim()) as { pid: number; val: string; n: number };
  assert.equal(b1Json.val, 'from_sub_b');
  assert.notEqual(b1Json.pid, a1Json.pid, 'distinct script paths under same cwd must not share worker');

  // 2nd and 3rd calls on sub_a must preserve logging output without loss or handler duplication
  for (const n of [2, 3]) {
    const res = await runWarmPythonCli('python3', ['./sub_a/handler.py'], {
      cwd: dir,
      stdinText: JSON.stringify({ n }),
      env: process.env,
      timeoutMs: 10_000,
    });
    assert.ok(res);
    assert.equal(res.exitCode, 0, res.stderr);
    const parsed = JSON.parse(res.stdout.trim()) as { pid: number; val: string; n: number };
    assert.equal(parsed.pid, a1Json.pid);
    assert.equal(parsed.val, 'from_sub_a');
    assert.equal(res.stderr.match(/BASIC:call-\d+/g)?.length, 1, `call ${n} stderr: ${res.stderr}`);
    assert.match(res.stderr, new RegExp(`BASIC:call-${n}`));
    assert.equal(res.stderr.match(/STREAM:\d+/g)?.length, 1, `call ${n} stderr: ${res.stderr}`);
    assert.match(res.stderr, new RegExp(`STREAM:${n}`));
  }

  // Editing local pure-Python helper.py is picked up cleanly on next warm call
  fs.writeFileSync(path.join(subA, 'helper.py'), 'VALUE = "from_sub_a_v2"\n');
  const a4 = await runWarmPythonCli('python3', ['./sub_a/handler.py'], {
    cwd: dir,
    stdinText: JSON.stringify({ n: 4 }),
    env: process.env,
    timeoutMs: 10_000,
  });
  assert.ok(a4);
  assert.equal(a4.exitCode, 0, a4.stderr);
  assert.equal((JSON.parse(a4.stdout.trim()) as { val: string }).val, 'from_sub_a_v2');

  // Editing handler.py itself invalidates scriptStamp and recycles the Python worker PID
  fs.writeFileSync(path.join(subA, 'handler.py'), `${runnerSource}\n# modified\n`);
  const a5 = await runWarmPythonCli('python3', ['./sub_a/handler.py'], {
    cwd: dir,
    stdinText: JSON.stringify({ n: 5 }),
    env: process.env,
    timeoutMs: 10_000,
  });
  assert.ok(a5);
  assert.equal(a5.exitCode, 0, a5.stderr);
  const a5Json = JSON.parse(a5.stdout.trim()) as { pid: number; val: string };
  assert.notEqual(a5Json.pid, a1Json.pid, 'modified scriptPath must recycle Python worker');
});

test('warm Node ESM pool reloads edited submodule ./sub.mjs with a recycled worker PID', {
  skip: process.platform === 'win32',
}, async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'opl-warm-esm-sub-'));
  const outsideDir = fs.mkdtempSync(path.join(os.tmpdir(), 'opl-warm-esm-ext-'));
  t.after(async () => {
    await disposeWarmContributionPools();
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(outsideDir, { recursive: true, force: true });
  });

  const subPath = path.join(dir, 'sub.mjs');
  const ownerPath = path.join(dir, 'owner.mjs');
  fs.writeFileSync(subPath, 'export const SUB_VERSION = 1;\n');
  fs.writeFileSync(ownerPath, [
    "import { SUB_VERSION } from './sub.mjs';",
    'export function handle() { return { pid: process.pid, subVersion: SUB_VERSION }; }',
  ].join('\n'));

  // Add a symlink loop inside cwd to verify treeStamp guard never hangs
  fs.symlinkSync(dir, path.join(dir, 'loop-link'));

  const r1 = await runEsmEntrypoint(dir, { module: './owner.mjs', export: 'handle' }, 'call', {}, {
    env: process.env,
  }) as { pid: number; subVersion: number };
  const r2 = await runEsmEntrypoint(dir, { module: './owner.mjs', export: 'handle' }, 'call', {}, {
    env: process.env,
  }) as { pid: number; subVersion: number };
  assert.equal(r1.subVersion, 1);
  assert.equal(r2.subVersion, 1);
  assert.equal(r1.pid, r2.pid, 'unmodified tree should reuse warm ESM worker');

  // Edit submodule only (owner.mjs untouched) -> treeStamp changes, old worker disposed, new worker PID spawned
  fs.writeFileSync(subPath, 'export const SUB_VERSION = 2;\n');
  const r3 = await runEsmEntrypoint(dir, { module: './owner.mjs', export: 'handle' }, 'call', {}, {
    env: process.env,
  }) as { pid: number; subVersion: number };
  assert.equal(r3.subVersion, 2, 'edited ./sub.mjs must reload cleanly');
  assert.notEqual(r3.pid, r1.pid, 'stale ESM worker must be recycled on treeStamp change');

  // Verify symlinked entrypoint outside cwd also reloads when its target changes via runWarmEsmCall
  const extSub = path.join(outsideDir, 'ext-sub.mjs');
  const extOwner = path.join(outsideDir, 'ext-owner.mjs');
  fs.writeFileSync(extSub, 'export const EXT = "v1";\n');
  fs.writeFileSync(extOwner, "import { EXT } from './ext-sub.mjs';\nexport function handle() { return { pid: process.pid, ext: EXT }; }\n");
  const linkedModPath = path.join(dir, 'linked-owner.mjs');
  fs.symlinkSync(extOwner, linkedModPath);

  const e1Res = await runWarmEsmCall(linkedModPath, 'handle', {}, {
    cwd: dir,
    env: process.env,
    timeoutMs: 10_000,
  });
  assert.equal(e1Res.handled, true);
  const e1 = e1Res.value as { pid: number; ext: string };
  assert.equal(e1.ext, 'v1');

  fs.writeFileSync(extSub, 'export const EXT = "v2";\n');
  const e2Res = await runWarmEsmCall(linkedModPath, 'handle', {}, {
    cwd: dir,
    env: process.env,
    timeoutMs: 10_000,
  });
  assert.equal(e2Res.handled, true);
  const e2 = e2Res.value as { pid: number; ext: string };
  assert.equal(e2.ext, 'v2');
  assert.notEqual(e2.pid, e1.pid);
});
