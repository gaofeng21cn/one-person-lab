import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';

import { verifyTaskLineage } from '@opl/ledger';
import {
  type ExecutorAdapter,
  type StageExecutionRequest,
} from '../src/index.ts';
import { createRunwayTestEnv } from './helpers/test-db.ts';

const LOGICAL_PATH = 'artifacts/shared/stage-next.decision.json';

function sha256Prefixed(text: string): string {
  return `sha256:${crypto.createHash('sha256').update(Buffer.from(text, 'utf8')).digest('hex')}`;
}

test('two Attempts rewriting one logical path keep diverging bytes verifiable in the ledger', async (t) => {
  const env = createRunwayTestEnv();
  t.after(() => env.cleanup());

  const writes = ['first-attempt-bytes', 'second-attempt-bytes'];
  let attemptNo = 0;
  const adapter: ExecutorAdapter = {
    capabilities: {
      executor_id: 'synthetic-executor',
      display_name: 'Attempt artifact store executor',
      models: [],
      supports_mcp_tools: false,
      supports_streaming: false,
      supports_session_resume: true,
      supports_reconcile_after_restart: false,
      supports_sandbox_modes: ['workspace-write', 'read-only'],
    },
    async healthCheck() { return { available: true }; },
    async reconcile() { return { state: 'lost' }; },
    async execute(req: StageExecutionRequest) {
      const payload = writes[attemptNo] ?? `unexpected-attempt-${attemptNo}`;
      attemptNo += 1;
      const target = path.join(req.workspace_root, LOGICAL_PATH);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, payload);
      return {
        status: 'succeeded' as const,
        artifact_refs: [{ path: LOGICAL_PATH, sha256: sha256Prefixed(payload) }],
      };
    },
  };
  env.registry.register(adapter);

  const task = env.store.createTask({
    title: 'Attempt artifact store',
    workspace_id: env.workspaceId,
    goal_prompt: 'Rewrite one logical artifact path from two Attempts.',
    stages: [{ stage_id: 'execute', executor_id: adapter.capabilities.executor_id }],
  });
  const stageRunId = task.stage_runs[0]!.stage_run_id;

  const verify = () => verifyTaskLineage(env.db, task.task_id, {
    workspace_root: env.workspaceDir,
    check_file_hashes: true,
    attempt_artifact_root: env.attemptArtifactDir,
  });
  const storedBytes = (ref: string) => fs.readFileSync(path.join(env.attemptArtifactDir, ref), 'utf8');

  const first = await env.runtime.executeStage(stageRunId);
  assert.equal(first.stage_run.status, 'completed');
  const second = await env.runtime.executeStage(stageRunId, {
    resume_session_ref: `test://${first.attempt_id}`,
  });
  assert.equal(second.stage_run.status, 'completed');
  assert.notEqual(first.attempt_id, second.attempt_id);

  const entries = env.ledgerStore
    .artifacts({ task_id: task.task_id })
    .filter((entry) => entry.payload.path === LOGICAL_PATH);
  assert.equal(entries.length, 2, 'both Attempts must keep their own ledger entry');
  const [firstEntry, secondEntry] = entries;
  assert.notEqual(firstEntry!.payload.sha256, secondEntry!.payload.sha256);
  assert.notEqual(firstEntry!.payload.attempt_artifact_ref, secondEntry!.payload.attempt_artifact_ref);
  // Each historical entry still resolves to the bytes its own Attempt wrote.
  assert.deepEqual(
    [storedBytes(firstEntry!.payload.attempt_artifact_ref!), storedBytes(secondEntry!.payload.attempt_artifact_ref!)],
    ['first-attempt-bytes', 'second-attempt-bytes'],
  );

  // The workspace now holds the second Attempt's bytes; both ledger entries verify.
  assert.equal(verify().ok, true);
  assert.deepEqual(verify().artifact_hash_mismatches, []);

  // A later change to the workspace path cannot invalidate either Attempt.
  fs.writeFileSync(path.join(env.workspaceDir, LOGICAL_PATH), 'bytes-written-after-both-attempts');
  assert.equal(verify().ok, true);

  // Entries recorded before the store existed stay on the legacy workspace basis.
  const legacy = env.ledgerStore.append({
    task_id: task.task_id,
    stage_run_id: stageRunId,
    attempt_id: first.attempt_id,
    entry_kind: 'artifact_ref',
    owner_id: 'opl.runway',
    payload: { path: LOGICAL_PATH, sha256: sha256Prefixed('bytes-written-after-both-attempts') },
  });
  assert.equal(verify().ok, true);
  fs.writeFileSync(path.join(env.workspaceDir, LOGICAL_PATH), 'workspace-drift-after-ledger-write');
  const legacyDrift = verify();
  assert.equal(legacyDrift.ok, false);
  assert.deepEqual(
    legacyDrift.artifact_hash_mismatches.map((m) => ({ entry_id: m.entry_id, basis: m.basis, reason: m.reason })),
    [{ entry_id: legacy.entry_id, basis: 'workspace', reason: 'hash_mismatch' }],
  );
  fs.writeFileSync(path.join(env.workspaceDir, LOGICAL_PATH), 'bytes-written-after-both-attempts');
  assert.equal(verify().ok, true);

  // A missing stored copy fails closed instead of silently re-reading the workspace.
  const firstStoredPath = path.join(env.attemptArtifactDir, firstEntry!.payload.attempt_artifact_ref!);
  const firstStoredBytes = fs.readFileSync(firstStoredPath);
  fs.rmSync(firstStoredPath);
  const missing = verify();
  assert.equal(missing.ok, false);
  assert.deepEqual(
    missing.artifact_hash_mismatches.map((m) => ({ entry_id: m.entry_id, basis: m.basis, reason: m.reason })),
    [{ entry_id: firstEntry!.entry_id, basis: 'attempt_artifact', reason: 'missing' }],
  );

  // A tampered stored copy fails on its digest, not on the workspace file.
  fs.writeFileSync(firstStoredPath, 'tampered');
  const tampered = verify();
  assert.equal(tampered.ok, false);
  assert.equal(tampered.artifact_hash_mismatches.length, 1);
  const [tamperedMismatch] = tampered.artifact_hash_mismatches;
  assert.equal(tamperedMismatch!.entry_id, firstEntry!.entry_id);
  assert.equal(tamperedMismatch!.basis, 'attempt_artifact');
  assert.equal(tamperedMismatch!.reason, 'hash_mismatch');
  assert.equal(tamperedMismatch!.expected_sha256, firstEntry!.payload.sha256);
  assert.notEqual(tamperedMismatch!.actual_sha256, firstEntry!.payload.sha256);

  fs.writeFileSync(firstStoredPath, firstStoredBytes);
  assert.equal(verify().ok, true);
});
