import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { MAX_LEDGER_REF_LENGTH, verifyTaskLineage } from '@opl/ledger';
import { sha256Prefixed } from '@opl/workspace';

import { RunwayRuntime, type ExecutionOutcome, type ExecutorAdapter } from '../src/index.ts';
import { createRunwayTestEnv, type RunwayTestEnv } from './helpers/test-db.ts';

const ARTIFACT_PATH = 'out/result.txt';
const EXECUTOR = 'artifact-test';
const SNAPSHOT_FAILED = 'ARTIFACT_SNAPSHOT_FAILED';

function createTask(env: RunwayTestEnv, workspaceId = env.workspaceId, taskId?: string) {
  return env.store.createTask({
    task_id: taskId,
    title: 'Attempt artifacts',
    workspace_id: workspaceId,
    goal_prompt: 'Produce a result.',
    stages: [{ stage_id: 'produce', executor_id: EXECUTOR }],
  });
}

function registerExecutor(
  env: RunwayTestEnv,
  execute: ExecutorAdapter['execute'],
  reconcile: ExecutorAdapter['reconcile'] = async () => ({ state: 'lost' }),
) {
  env.registry.register({
    capabilities: {
      executor_id: EXECUTOR,
      display_name: 'Artifact test executor',
      models: [],
      supports_mcp_tools: false,
      supports_streaming: false,
      supports_session_resume: true,
      supports_reconcile_after_restart: true,
      supports_sandbox_modes: ['workspace-write', 'read-only'],
    },
    async healthCheck() { return { available: true }; },
    execute,
    reconcile,
  });
}

function writeArtifact(workspaceRoot: string, text: string, rel = ARTIFACT_PATH) {
  const dest = path.join(workspaceRoot, rel);
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  fs.writeFileSync(dest, text);
  return { path: rel, sha256: sha256Prefixed(text) };
}

test('each Attempt retains its own bytes and legacy refs still use the workspace', async (t) => {
  const env = createRunwayTestEnv({ attemptArtifactDir: 'attempt-artifacts' });
  t.after(() => env.cleanup());
  const root = env.attemptArtifactDir!;
  const writes = ['first attempt', 'second attempt'];
  let execution = 0;
  registerExecutor(env, async ({ workspace_root }) => {
    const artifact = writeArtifact(workspace_root, writes[execution++]!);
    return { status: 'succeeded', artifact_refs: [artifact] };
  });

  const task = createTask(env);
  const stageId = task.stage_runs[0]!.stage_run_id;
  const first = await env.runtime.executeStage(stageId);
  const second = await env.runtime.executeStage(stageId, { resume_session_ref: 'test-session' });
  assert.equal(first.stage_run.status, 'completed');
  assert.equal(second.stage_run.status, 'completed');

  const entries = env.ledgerStore.artifacts({ task_id: task.task_id });
  assert.equal(entries.length, 2);
  const firstEntry = entries.find((entry) => entry.attempt_id === first.attempt_id)!;
  const secondEntry = entries.find((entry) => entry.attempt_id === second.attempt_id)!;
  assert.notEqual(firstEntry.payload.attempt_artifact_ref, secondEntry.payload.attempt_artifact_ref);
  const firstCopy = path.join(root, firstEntry.payload.attempt_artifact_ref!);
  const secondCopy = path.join(root, secondEntry.payload.attempt_artifact_ref!);
  assert.deepEqual([firstCopy, secondCopy].map((file) => fs.readFileSync(file, 'utf8')), writes);

  const verify = () => verifyTaskLineage(env.db, task.task_id, {
    workspace_root: env.workspaceDir,
    attempt_artifact_root: root,
    check_file_hashes: true,
  });
  assert.equal(verify().ok, true);
  const legacyArtifact = writeArtifact(env.workspaceDir, 'later workspace write');
  assert.equal(verify().ok, true);
  assert.equal(env.ledgerStore.verifyLineage(task.task_id, {
    attempt_artifact_root: root,
    check_file_hashes: true,
  }).ok, true);
  assert.equal(verifyTaskLineage(env.db, task.task_id).ok, true);

  const withoutRoot = verifyTaskLineage(env.db, task.task_id, {
    workspace_root: env.workspaceDir,
    check_file_hashes: true,
  });
  assert.equal(withoutRoot.ok, false);
  assert.deepEqual(
    withoutRoot.artifact_hash_mismatches.map(({ basis, reason }) => ({ basis, reason })),
    [firstEntry, secondEntry].map(() => ({ basis: 'attempt_artifact', reason: 'missing' })),
  );

  const legacy = env.ledgerStore.append({
    task_id: task.task_id,
    entry_kind: 'artifact_ref',
    owner_id: 'opl.runway',
    payload: legacyArtifact,
  });
  writeArtifact(env.workspaceDir, 'workspace drift');
  assert.deepEqual(verify().artifact_hash_mismatches.map(({ entry_id, basis, reason }) => ({
    entry_id, basis, reason,
  })), [{ entry_id: legacy.entry_id, basis: 'workspace', reason: 'hash_mismatch' }]);

  writeArtifact(env.workspaceDir, 'later workspace write');
  fs.rmSync(firstCopy);
  assert.deepEqual(verify().artifact_hash_mismatches.map(({ entry_id, basis, reason }) => ({
    entry_id, basis, reason,
  })), [{ entry_id: firstEntry.entry_id, basis: 'attempt_artifact', reason: 'missing' }]);
  fs.writeFileSync(firstCopy, 'tampered copy');
  const tampered = verify();
  assert.equal(tampered.ok, false);
  assert.deepEqual(tampered.artifact_hash_mismatches, [{
    entry_id: firstEntry.entry_id,
    path: ARTIFACT_PATH,
    basis: 'attempt_artifact',
    reason: 'hash_mismatch',
    expected_sha256: firstEntry.payload.sha256,
    actual_sha256: sha256Prefixed('tampered copy'),
  }]);
  fs.writeFileSync(firstCopy, writes[0]!);
  assert.equal(verify().ok, true);
});

test('configured capture follows confined symlinks and fits long paths in ledger refs', async (t) => {
  const env = createRunwayTestEnv({ attemptArtifactDir: 'attempt-artifacts' });
  t.after(() => env.cleanup());
  const longPath = [...Array(5).fill('x'.repeat(176)), 'data.txt'].join('/');
  registerExecutor(env, async ({ workspace_root }) => {
    const artifact = writeArtifact(workspace_root, 'artifact bytes', longPath);
    writeArtifact(workspace_root, 'artifact bytes', 'target.txt');
    fs.symlinkSync('target.txt', path.join(workspace_root, 'alias.txt'));
    return {
      status: 'human_gate',
      human_gate: { question: 'Review the output.' },
      artifact_refs: [artifact, { ...artifact, path: 'alias.txt' }],
    };
  });

  const task = createTask(env, env.workspaceId, 'task'.repeat(30));
  const result = await env.runtime.executeStage(task.stage_runs[0]!.stage_run_id, { sandbox_mode: 'read-only' });
  assert.equal(result.outcome.status, 'human_gate', result.outcome.error?.message);
  assert.equal(env.store.getAttempt(result.attempt_id).status, 'succeeded');
  const entries = env.ledgerStore.artifacts({ task_id: task.task_id });
  assert.deepEqual(entries.map((entry) => entry.payload.path).sort(), ['alias.txt', longPath]);
  for (const entry of entries) {
    const ref = entry.payload.attempt_artifact_ref!;
    assert.ok(ref.length <= MAX_LEDGER_REF_LENGTH);
    assert.equal(fs.readFileSync(path.join(env.attemptArtifactDir!, ref), 'utf8'), 'artifact bytes');
  }
  assert.match(entries.find((entry) => entry.payload.path === longPath)!.payload.attempt_artifact_ref!, /\/hashed\//);
});

test('normal closeout commits an execution blocker when the artifact store is unwritable', async (t) => {
  const env = createRunwayTestEnv({ attemptArtifactDir: 'blocked' });
  t.after(() => env.cleanup());
  fs.writeFileSync(env.attemptArtifactDir!, 'blocks creation of the artifact directory');
  const usage = { duration_ms: 42 };
  registerExecutor(env, async ({ workspace_root }) => ({
    status: 'succeeded',
    artifact_refs: [writeArtifact(workspace_root, 'result')],
    usage,
  }));

  const task = createTask(env);
  const result = await env.runtime.executeStage(task.stage_runs[0]!.stage_run_id);
  const stored = env.store.getTask(task.task_id);
  assert.equal(result.outcome.status, 'failed');
  assert.equal(result.outcome.error?.code, SNAPSHOT_FAILED);
  assert.equal(result.outcome.error?.retryable, true);
  assert.deepEqual(result.outcome.artifact_refs, []);
  assert.equal(stored.status, 'awaiting_human');
  assert.equal(stored.stage_runs[0]!.status, 'human_gate');
  const gate = JSON.parse(stored.stage_runs[0]!.human_gate_json!);
  assert.equal(gate.kind, 'execution_blocker');
  assert.deepEqual(gate.options, ['retry_stage', 'cancel']);
  const attempt = stored.attempts[0]!;
  assert.equal(attempt.status, 'failed');
  assert.deepEqual(JSON.parse(attempt.usage_json), usage);
  assert.deepEqual(JSON.parse(attempt.error_json!), {
    code: SNAPSHOT_FAILED, message: result.outcome.error!.message, retryable: true,
  });
  assert.equal(env.runtime.leaseManager.isTracked(attempt.attempt_id), false);
  assert.deepEqual(fs.readdirSync(path.join(env.tmpDir, 'pre-snapshots')), []);
  assert.deepEqual(result.ledger_entries.map(({ entry_kind }) => entry_kind), ['typed_blocker', 'failed_path_note']);
  assert.equal(result.ledger_entries[0]!.payload.code, SNAPSHOT_FAILED);
  assert.equal(result.ledger_entries[0]!.payload.retryable, true);
});

test('restart records an artifact blocker and continues through later Attempts and orphaned stages', async (t) => {
  const env = createRunwayTestEnv({ attemptArtifactDir: 'blocked' });
  t.after(() => env.cleanup());
  fs.writeFileSync(env.attemptArtifactDir!, 'blocks creation of the artifact directory');
  const task = createTask(env);
  const cleanWorkspace = env.workspaceService.initWorkspace({
    name: 'Metadata only', root_path: fs.mkdtempSync(path.join(env.tmpDir, 'clean-')), domain_id: 'mas',
  });
  const later = createTask(env, cleanWorkspace.workspace_id);
  const orphan = createTask(env);
  const start = (bundle: typeof task) => env.store.createAttempt({
    stage_run_id: bundle.stage_runs[0]!.stage_run_id,
    expected_stage_revision: bundle.stage_runs[0]!.revision,
    executor_id: EXECUTOR,
    role: 'producer',
    lease_expires_at: new Date(0).toISOString(),
  }).attempt;
  const firstAttempt = start(task);
  const laterAttempt = start(later);
  env.store.commitStageTransitionAtomic({
    stage_run_id: orphan.stage_runs[0]!.stage_run_id,
    expected_revision: orphan.stage_runs[0]!.revision,
    next_stage_status: 'running',
    ledger_entries: [],
  });
  writeArtifact(env.workspaceDir, 'generated before restart');
  writeArtifact(cleanWorkspace.root_path, 'Finder metadata', '.DS_Store');
  const preSnapshotDir = path.join(env.tmpDir, 'pre-snapshots');
  fs.mkdirSync(preSnapshotDir);
  fs.writeFileSync(path.join(preSnapshotDir, `${firstAttempt.attempt_id}.json`), '{}');
  registerExecutor(env, async () => assert.fail('recovery should never replay execute'), async () => ({
    state: 'completed',
    outcome: { status: 'succeeded', artifact_refs: [], usage: { duration_ms: 7 } },
  }));

  const report = await env.runtime.reconcile();
  assert.equal(report.scanned_attempts, 2);
  assert.equal(report.harvested, 1);
  assert.equal(report.interrupted, 2);
  assert.equal(report.scanned_orphaned_stages, 1);
  const failed = env.store.getTask(task.task_id);
  assert.equal(failed.status, 'awaiting_human');
  assert.equal(failed.stage_runs[0]!.status, 'human_gate');
  assert.equal(JSON.parse(failed.stage_runs[0]!.human_gate_json!).kind, 'restart_reconcile_blocker');
  assert.equal(failed.attempts[0]!.status, 'failed');
  assert.equal(JSON.parse(failed.attempts[0]!.error_json!).code, SNAPSHOT_FAILED);
  assert.deepEqual(JSON.parse(failed.attempts[0]!.usage_json), { duration_ms: 7 });
  assert.deepEqual(fs.readdirSync(preSnapshotDir), []);
  const timeline = env.ledgerStore.timeline({ task_id: task.task_id });
  assert.deepEqual(timeline.map(({ entry_kind }) => entry_kind), ['typed_blocker']);
  assert.equal(timeline[0]!.payload.code, SNAPSHOT_FAILED);
  assert.ok(env.events.some((event) =>
    event.kind === 'reconciled' && event.attempt_id === firstAttempt.attempt_id && event.state === 'failed'));
  assert.equal(env.store.getAttempt(laterAttempt.attempt_id).status, 'succeeded');
  assert.deepEqual(env.ledgerStore.artifacts({ task_id: later.task_id }), []);
  assert.equal(env.store.getTask(orphan.task_id).stage_runs[0]!.status, 'human_gate');
});

test('metadata-only success and executor failures are independent of artifact store availability', async (t) => {
  const env = createRunwayTestEnv({ attemptArtifactDir: 'blocked' });
  t.after(() => env.cleanup());
  fs.writeFileSync(env.attemptArtifactDir!, 'blocks creation of the artifact directory');
  registerExecutor(env, async ({ workspace_root }) => {
    writeArtifact(workspace_root, 'Finder metadata', 'out/.DS_Store');
    return { status: 'succeeded', artifact_refs: [] };
  });
  const empty = await env.runtime.executeStage(createTask(env).stage_runs[0]!.stage_run_id);
  assert.equal(empty.stage_run.status, 'completed');
  assert.deepEqual(empty.outcome.artifact_refs, []);

  for (const status of ['failed', 'timed_out', 'cancelled'] as const) {
    const error = { code: 'EXECUTOR_STOPPED', message: 'Executor stopped.', retryable: true };
    registerExecutor(env, async ({ workspace_root }): Promise<ExecutionOutcome> => ({
      status,
      artifact_refs: [writeArtifact(workspace_root, 'unfinished artifact')],
      error,
    }));
    const task = createTask(env);
    const result = await env.runtime.executeStage(task.stage_runs[0]!.stage_run_id);
    assert.equal(result.outcome.status, status);
    assert.deepEqual(result.outcome.error, error);
    const [artifact] = env.ledgerStore.artifacts({ task_id: task.task_id });
    assert.equal(artifact?.payload.path, ARTIFACT_PATH);
    assert.equal(artifact?.payload.attempt_artifact_ref, undefined);
  }
});

test('standalone Runway preserves workspace refs without creating a temporary artifact store', async (t) => {
  const env = createRunwayTestEnv();
  t.after(() => env.cleanup());
  const tempRoot = fs.mkdtempSync(path.join(env.tmpDir, 'temp-'));
  t.mock.method(os, 'tmpdir', () => tempRoot);
  const runtime = new RunwayRuntime({
    db: env.db,
    store: env.store,
    registry: env.registry,
    workspaceService: env.workspaceService,
    preSnapshotDir: path.join(env.tmpDir, 'pre-snapshots'),
  });
  registerExecutor(env, async ({ workspace_root }) => ({
    status: 'succeeded',
    artifact_refs: [writeArtifact(workspace_root, 'standalone result')],
  }));
  const task = createTask(env);
  const result = await runtime.executeStage(task.stage_runs[0]!.stage_run_id);
  assert.equal(result.stage_run.status, 'completed');
  assert.deepEqual(env.ledgerStore.artifacts({ task_id: task.task_id }).map(({ payload }) => payload), [{
    path: ARTIFACT_PATH, sha256: sha256Prefixed('standalone result'),
  }]);
  assert.deepEqual(fs.readdirSync(tempRoot), []);
});

test('workspace snapshots traverse sorted breadth-first paths and retain outputs outside tool caches', async (t) => {
  const env = createRunwayTestEnv({ attemptArtifactDir: 'attempt-artifacts', maxWorkspaceSnapshotFiles: 40 });
  t.after(() => env.cleanup());
  const paths = [
    'z.txt', 'b/second.txt', 'a/nested/deep.txt', 'a/z.txt', 'a/first.txt',
    'docs/readme.md', 'reports/checks.json', 'out/output.txt', 'artifacts/evidence.txt',
    '.venv/generated.txt', 'a/__pycache__/generated.txt',
  ];
  const expected = [
    'z.txt', 'a/first.txt', 'a/z.txt', 'artifacts/evidence.txt', 'b/second.txt',
    'docs/readme.md', 'out/output.txt', 'reports/checks.json', 'a/nested/deep.txt',
  ];
  for (const rel of paths) writeArtifact(env.workspaceDir, 'old', rel);
  registerExecutor(env, async ({ workspace_root, attempt_id }) => {
    const baseline = JSON.parse(fs.readFileSync(path.join(env.tmpDir, 'pre-snapshots', attempt_id + '.json'), 'utf8'));
    assert.deepEqual(Object.keys(baseline.files), expected);
    assert.equal(baseline.truncated, false);
    for (const rel of paths) writeArtifact(workspace_root, 'new', rel);
    return { status: 'succeeded', artifact_refs: [] };
  });
  const task = createTask(env);
  const result = await env.runtime.executeStage(task.stage_runs[0]!.stage_run_id);
  assert.equal(result.outcome.status, 'succeeded');
  assert.deepEqual(env.ledgerStore.artifacts({ task_id: task.task_id }).map((entry) => entry.payload.path), expected);
});

test('workspace snapshot overflow harvests new and modified files beyond the hash budget', async (t) => {
  const env = createRunwayTestEnv({ attemptArtifactDir: 'attempt-artifacts', maxWorkspaceSnapshotFiles: 5 });
  t.after(() => env.cleanup());
  const old = new Date(Date.now() - 60_000);
  for (let index = 0; index < 25; index += 1) {
    const rel = 'out/file-' + String(index).padStart(2, '0') + '.txt';
    writeArtifact(env.workspaceDir, 'untouched', rel);
    fs.utimesSync(path.join(env.workspaceDir, rel), old, old);
  }
  const warnings = t.mock.method(process, 'emitWarning', () => {});
  const modified = 'out/file-24.txt';
  const created = 'reports/new.txt';
  registerExecutor(env, async ({ workspace_root }) => {
    writeArtifact(workspace_root, 'updated file', modified);
    writeArtifact(workspace_root, 'new report', created);
    return { status: 'succeeded', artifact_refs: [] };
  });
  const task = createTask(env);
  const result = await env.runtime.executeStage(task.stage_runs[0]!.stage_run_id);
  assert.equal(result.stage_run.status, 'completed');
  const artifacts = env.ledgerStore.artifacts({ task_id: task.task_id });
  assert.deepEqual(artifacts.map(({ payload }) => payload.path), [modified, created]);
  assert.deepEqual(artifacts.map(({ payload, attempt_id }) => {
    assert.equal(attempt_id, result.attempt_id);
    assert.ok(payload.attempt_artifact_ref);
    return fs.readFileSync(path.join(env.attemptArtifactDir!, payload.attempt_artifact_ref), 'utf8');
  }), ['updated file', 'new report']);
  assert.equal(warnings.mock.calls.length, 1);
  assert.deepEqual(warnings.mock.calls[0]!.arguments[1], { code: 'workspace_snapshot_truncated' });
});

test('workspace snapshot detects a same-size overwrite with the same recent mtime and inode', async (t) => {
  const env = createRunwayTestEnv({ attemptArtifactDir: 'attempt-artifacts' });
  t.after(() => env.cleanup());
  const file = path.join(env.workspaceDir, ARTIFACT_PATH);
  writeArtifact(env.workspaceDir, 'old!');
  const mtime = new Date(Math.floor(Date.now() / 1000) * 1000);
  fs.utimesSync(file, mtime, mtime);
  const before = fs.statSync(file, { bigint: true });
  registerExecutor(env, async ({ workspace_root }) => {
    writeArtifact(workspace_root, 'new!');
    fs.utimesSync(file, mtime, mtime);
    const after = fs.statSync(file, { bigint: true });
    assert.deepEqual([after.size, after.mtimeNs, after.ino], [before.size, before.mtimeNs, before.ino]);
    return { status: 'succeeded', artifact_refs: [] };
  });
  const task = createTask(env);
  const result = await env.runtime.executeStage(task.stage_runs[0]!.stage_run_id);
  assert.equal(result.stage_run.status, 'completed');
  assert.deepEqual(env.ledgerStore.artifacts({ task_id: task.task_id }).map(({ payload }) => payload.sha256),
    [sha256Prefixed('new!')]);
});

test('restart harvests all recent workspace files in breadth-first order when the baseline is missing', async (t) => {
  const env = createRunwayTestEnv({ attemptArtifactDir: 'attempt-artifacts' });
  t.after(() => env.cleanup());
  const task = createTask(env);
  const stage = task.stage_runs[0]!;
  env.store.createAttempt({
    stage_run_id: stage.stage_run_id,
    expected_stage_revision: stage.revision,
    executor_id: EXECUTOR,
    role: 'producer',
    lease_expires_at: new Date(0).toISOString(),
  });
  registerExecutor(env, async () => assert.fail('recovery should never replay execute'), async () => ({
    state: 'completed', outcome: { status: 'succeeded', artifact_refs: [] },
  }));
  const expected = ['docs/summary.txt'];
  for (let index = 0; index < 505; index += 1) {
    expected.push('out/old-layout/file-' + String(index).padStart(3, '0') + '.txt');
  }
  for (const rel of [...expected].reverse()) writeArtifact(env.workspaceDir, 'generated', rel);
  writeArtifact(env.workspaceDir, 'cache', 'a/.venv/generated.txt');

  assert.equal((await env.runtime.reconcile()).harvested, 1);
  assert.deepEqual(
    env.ledgerStore.artifacts({ task_id: task.task_id, limit: 1000 }).map(({ payload }) => payload.path),
    expected,
  );
});

test('parallel tasks sharing workspace_root isolate swept artifacts via artifact_domain', async (t) => {
  const env = createRunwayTestEnv({ attemptArtifactDir: 'attempt-artifacts', maxWorkspaceSnapshotFiles: 10 });
  t.after(() => env.cleanup());

  for (let i = 0; i < 30; i += 1) {
    writeArtifact(env.workspaceDir, `unrelated-${i}`, `shared-noise/file-${String(i).padStart(2, '0')}.txt`);
  }
  const warnings = t.mock.method(process, 'emitWarning', () => {});

  assert.throws(
    () => env.store.createTask({
      title: 'Escaping domain',
      workspace_id: env.workspaceId,
      goal_prompt: 'Reject escape',
      artifact_domain: ['../outside'],
    }),
    { code: 'INVALID_INPUT' },
  );

  const barrier: Array<() => void> = [];
  let arrived = 0;
  const taskCount = 5;
  registerExecutor(env, async ({ workspace_root, task_id }) => {
    arrived += 1;
    if (arrived === taskCount) {
      while (barrier.length > 0) barrier.shift()!();
    } else {
      await new Promise<void>((resolve) => barrier.push(resolve));
    }
    writeArtifact(workspace_root, `payload-${task_id}`, `runs/${task_id}/output.txt`);
    return { status: 'succeeded', artifact_refs: [] };
  });

  const bundles = Array.from({ length: taskCount }, (_, idx) => {
    const tid = `parallel-task-${idx + 1}`;
    return env.store.createTask({
      task_id: tid,
      title: `Parallel ${idx + 1}`,
      workspace_id: env.workspaceId,
      goal_prompt: 'Write scoped output',
      artifact_domain: [`./runs/${tid}/`],
      stages: [{ stage_id: 'produce', executor_id: EXECUTOR }],
    });
  });

  const results = await Promise.all(
    bundles.map((bundle) => env.runtime.executeStage(bundle.stage_runs[0]!.stage_run_id)),
  );

  for (const [idx, res] of results.entries()) {
    const tid = `parallel-task-${idx + 1}`;
    assert.equal(res.stage_run.status, 'completed');
    const recorded = env.ledgerStore.artifacts({ task_id: tid });
    assert.deepEqual(recorded.map((e) => e.payload.path), [`runs/${tid}/output.txt`]);
    assert.equal(
      verifyTaskLineage(env.db, tid, {
        workspace_root: env.workspaceDir,
        attempt_artifact_root: env.attemptArtifactDir,
        check_file_hashes: true,
      }).ok,
      true,
    );
  }
  assert.equal(warnings.mock.calls.length, 0);
});

test('swept concurrent foreign file mutation is skipped while explicit artifact drift still fails closed', async (t) => {
  const env = createRunwayTestEnv({ attemptArtifactDir: 'attempt-artifacts' });
  t.after(() => env.cleanup());
  const warnings = t.mock.method(process, 'emitWarning', () => {});
  const realReadFileSync = fs.readFileSync.bind(fs);
  const foreignAbs = path.join(fs.realpathSync(env.workspaceDir), 'foreign/inflight.txt');

  let mutateOnRead = 3;
  let foreignReads = 0;
  t.mock.method(fs, 'readFileSync', ((target: fs.PathOrFileDescriptor, ...rest: unknown[]) => {
    if (typeof target === 'string' && path.resolve(target) === path.resolve(foreignAbs)) {
      foreignReads += 1;
      if (foreignReads === mutateOnRead) {
        return Buffer.from('mutated-by-sibling-mid-closeout');
      }
    }
    return (realReadFileSync as (...args: unknown[]) => unknown)(target, ...rest);
  }) as typeof fs.readFileSync);

  registerExecutor(env, async ({ workspace_root }) => {
    writeArtifact(workspace_root, 'own-stable-bytes', 'own/stable.txt');
    writeArtifact(workspace_root, 'initial-foreign-bytes', 'foreign/inflight.txt');
    return { status: 'succeeded', artifact_refs: [] };
  });

  const sweptTask = createTask(env);
  const sweptRes = await env.runtime.executeStage(sweptTask.stage_runs[0]!.stage_run_id);
  assert.equal(sweptRes.stage_run.status, 'completed');
  assert.deepEqual(sweptRes.outcome.artifact_refs.map((a) => a.path), ['own/stable.txt']);
  assert.deepEqual(
    env.ledgerStore.artifacts({ task_id: sweptTask.task_id }).map((e) => e.payload.path),
    ['own/stable.txt'],
  );
  assert.ok(
    warnings.mock.calls.some((call) => (call.arguments[1] as { code?: string } | undefined)?.code === 'workspace_artifact_concurrent_write_skipped'),
  );

  foreignReads = 0;
  mutateOnRead = 2;
  registerExecutor(env, async ({ workspace_root }) => {
    const explicit = writeArtifact(workspace_root, 'initial-explicit-bytes', 'foreign/inflight.txt');
    return { status: 'succeeded', artifact_refs: [explicit] };
  });
  const explicitTask = createTask(env);
  const explicitRes = await env.runtime.executeStage(explicitTask.stage_runs[0]!.stage_run_id, { sandbox_mode: 'read-only' });
  assert.equal(explicitRes.outcome.status, 'failed');
  assert.equal(explicitRes.outcome.error?.code, SNAPSHOT_FAILED);
});
