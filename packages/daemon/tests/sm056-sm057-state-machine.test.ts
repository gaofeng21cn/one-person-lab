import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';

import {
  KernelError,
  acquireAdvisoryLock,
  captureProcessIdentity,
  openSqliteStore,
} from '@opl/core';
import { ensureConnectSchema } from '@opl/connect';
import { PackError, PackStore } from '@opl/pack';
import { RunwayError, ensureRunwaySchema } from '@opl/runway';
import { createWorkspaceService, ensureWorkspaceSchema } from '@opl/workspace';
import { createDaemonSandbox, type DaemonSandbox } from './helpers/sandbox.ts';

const sandboxes: DaemonSandbox[] = [];
const tempDirs: string[] = [];

function mkTmp(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (sandboxes.length > 0) {
    await sandboxes.pop()!.cleanup();
  }
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('SM-056b & SM-057: Core Framework Explicit State-Machine & Concurrent Persistence Regressions', () => {
  it('SM-056b: PackStore enforces terminal monotonicity on package_operations', () => {
    const root = mkTmp('sm056-packstore-');
    const db = openSqliteStore(path.join(root, 'pack.sqlite'));
    try {
      ensureConnectSchema(db);
      const store = new PackStore({ db, skipMigrations: true });
      const op = store.createOperation({
        package_id: 'pkg-mono',
        action: 'install',
        status: 'downloading',
      });

      const cancelled = store.transitionOperation(op.op_id, {
        status: 'cancelled',
        error: { code: 'PACK_OPERATION_CANCELLED', message: 'cancelled by user' },
      });
      assert.equal(cancelled.status, 'cancelled');

      // Idempotent same-status call returns terminal record without mutating
      const idemp = store.transitionOperation(op.op_id, { status: 'cancelled' });
      assert.equal(idemp.status, 'cancelled');

      // Late async progress or completion callback MUST NOT resurrect cancelled/failed/succeeded operation
      for (const illegalNext of ['downloading', 'verifying', 'installing', 'succeeded', 'failed'] as const) {
        assert.throws(
          () => store.transitionOperation(op.op_id, { status: illegalNext }),
          (err: unknown) => err instanceof PackError && err.code === 'PACK_OPERATION_TERMINAL',
        );
      }
      assert.equal(store.getOperation(op.op_id)?.status, 'cancelled');
    } finally {
      db.close();
    }
  });

  it('SM-057a: Workspace commitWriteback enforces two-phase proposed->committing->committed/failed and restores pre-image bytes on DB conflict', () => {
    const root = mkTmp('sm057-ws-');
    const db = openSqliteStore(path.join(root, 'ws.sqlite'));
    try {
      ensureConnectSchema(db);
      ensureWorkspaceSchema(db);
      ensureRunwaySchema(db);

      const srcDir = path.join(root, 'kb');
      fs.mkdirSync(srcDir, { recursive: true });
      const targetFile = path.join(srcDir, 'note.md');
      fs.writeFileSync(targetFile, 'Original v1 content\n', 'utf8');

      const wsService = createWorkspaceService({ db, stateDir: root, discoverUserProfiles: false });
      const src = wsService.bindSource({
        scope: 'project_local',
        adapter_kind: 'local_dir',
        root_path: srcDir,
      });

      const prop = wsService.proposeWriteback({
        source_id: src.source_id,
        target_path: 'note.md',
        content: 'Updated v2 content\n',
        accepted_revision: '1',
      });
      assert.equal(prop.status, 'proposed');

      const committed = wsService.commitWriteback({
        proposal_id: prop.proposal_id,
        content: 'Updated v2 content\n',
        require_unchanged_before: true,
      });
      assert.equal(committed.committed, true);
      assert.equal(committed.new_revision, '2');
      assert.equal(fs.readFileSync(targetFile, 'utf8'), 'Updated v2 content\n');

      const propRow = db
        .prepare('SELECT status FROM workspace_writeback_proposals WHERE proposal_id = ?')
        .get(prop.proposal_id) as { status: string };
      assert.equal(propRow.status, 'committed');

      // Re-committing an already-committed proposal is rejected cleanly without mutating disk
      assert.throws(
        () =>
          wsService.commitWriteback({
            proposal_id: prop.proposal_id,
            content: 'Updated v2 content\n',
          }),
        (err: unknown) =>
          typeof err === 'object' &&
          err !== null &&
          (err as { code?: string }).code === 'REVISION_CONFLICT',
      );

      // Simulate Phase-2 ledger foreign-key failure AFTER disk write: disk MUST roll back to v2 pre-image and proposal marked 'failed'!
      const propFail = wsService.proposeWriteback({
        source_id: src.source_id,
        target_path: 'note.md',
        content: 'Corrupt v3 content that should roll back\n',
        accepted_revision: '2',
      });
      assert.throws(() =>
        wsService.commitWriteback({
          proposal_id: propFail.proposal_id,
          content: 'Corrupt v3 content that should roll back\n',
          ledger: {
            task_id: 'nonexistent-task-fk-violation',
            owner_id: 'test-owner',
          },
        }),
      );
      // Pre-image on disk is preserved byte-for-byte, source revision stays '2', and proposal status is 'failed'
      assert.equal(fs.readFileSync(targetFile, 'utf8'), 'Updated v2 content\n');
      assert.equal(wsService.getSource(src.source_id).accepted_revision, '2');
      const failedRow = db
        .prepare('SELECT status, error_message FROM workspace_writeback_proposals WHERE proposal_id = ?')
        .get(propFail.proposal_id) as { status: string; error_message: string | null };
      assert.equal(failedRow.status, 'failed');
      assert.ok(failedRow.error_message && failedRow.error_message.length > 0);
    } finally {
      db.close();
    }
  });

  it('SM-057b: file-lock captures macOS/Linux proc_start_time_ticks, protects live holders, and reclaims reused PIDs', () => {
    const root = mkTmp('sm057-lock-');
    const selfIdentity = captureProcessIdentity(process.pid);
    if (process.platform === 'darwin' || process.platform === 'linux') {
      assert.ok(
        typeof selfIdentity.proc_start_time_ticks === 'string' && selfIdentity.proc_start_time_ticks.length > 0,
        'Expected non-empty proc_start_time_ticks on macOS/Linux',
      );
    }

    // 1. Live holder with matching proc_start_time_ticks + preserveLiveHolder: true MUST NOT be evicted even past staleAfterMs
    const liveLock = path.join(root, 'live.lock');
    fs.writeFileSync(
      liveLock,
      JSON.stringify({
        owner_id: 'live-daemon',
        pid: process.pid,
        acquired_at: new Date(Date.now() - 60_000).toISOString(),
        process_identity: selfIdentity,
        stale_after_ms: 10,
      }),
      { mode: 0o600 },
    );
    const oldDate = new Date(Date.now() - 60_000);
    fs.utimesSync(liveLock, oldDate, oldDate);

    assert.throws(
      () => acquireAdvisoryLock(liveLock, { ownerId: 'contender', preserveLiveHolder: true, staleAfterMs: 10, timeoutMs: 0 }),
      (err: unknown) => err instanceof KernelError && err.code === 'LOCK_CONTENTION',
    );

    // 2. Reused PID (same numeric live PID, different recorded proc_start_time_ticks) MUST be reclaimed even with preserveLiveHolder: true
    if (selfIdentity.proc_start_time_ticks !== null) {
      const reusedLock = path.join(root, 'reused-pid.lock');
      fs.writeFileSync(
        reusedLock,
        JSON.stringify({
          owner_id: 'crashed-prior-incarnation',
          pid: process.pid,
          acquired_at: new Date(Date.now() - 60_000).toISOString(),
          process_identity: {
            pid: process.pid,
            proc_start_time_ticks: 'Mon Jan  1 00:00:00 1990',
            boot_id: selfIdentity.boot_id,
          },
          stale_after_ms: 1_800_000,
        }),
        { mode: 0o600 },
      );
      const reclaimed = acquireAdvisoryLock(reusedLock, {
        ownerId: 'reclaimed-after-pid-reuse',
        preserveLiveHolder: true,
        timeoutMs: 0,
      });
      assert.equal(reclaimed.owner_id, 'reclaimed-after-pid-reuse');
      assert.equal(reclaimed.release(), true);
    }
  });

  it('SM-057c: requeueStageForResume rejects active/queued/cancelled stages and atomically cascade-resets downstream stages and attempts', async () => {
    const sb = createDaemonSandbox();
    sandboxes.push(sb);
    const srv = await sb.startInProcess();

    const ws = srv.runtime.workspaceService.initWorkspace({
      root_path: sb.workspaceDir,
      name: 'Cascade Reset WS',
    });
    const created = srv.runtime.runwayRuntime.createTask({
      workspace_id: ws.workspace_id,
      title: 'Three-stage cascade task',
      goal_prompt: 'Verify upstream requeue resets downstream stages',
      stages: [
        { stage_id: 's1', executor_id: 'codex' },
        { stage_id: 's2', executor_id: 'codex' },
        { stage_id: 's3', executor_id: 'codex' },
      ],
    });
    const [s1, s2, s3] = created.stage_runs;

    // Reject requeue when stage is already queued
    assert.throws(
      () => srv.runtime.requeueStageForResume(s1!.stage_run_id),
      (err: unknown) => err instanceof RunwayError && err.code === 'INVALID_STAGE_STATE',
    );

    // Run all 3 stages to completion
    await srv.runtime.launchNextStageInBackground(created.task_id);
    const completedBundle = srv.runtime.runwayRuntime.getTask(created.task_id);
    assert.equal(completedBundle.status, 'completed');
    assert.deepEqual(
      completedBundle.stage_runs.map((s) => s.status),
      ['completed', 'completed', 'completed'],
    );
    assert.equal(completedBundle.attempts.filter((a) => a.status === 'succeeded').length, 3);

    // Requeue s1 -> must reset s1, s2, s3 to 'queued', mark s2 & s3 prior succeeded attempts 'interrupted', and reopen task to 'active'
    srv.runtime.requeueStageForResume(s1!.stage_run_id);
    const afterRequeue = srv.runtime.runwayRuntime.getTask(created.task_id);
    assert.equal(afterRequeue.status, 'active');
    assert.deepEqual(
      afterRequeue.stage_runs.map((s) => s.status),
      ['queued', 'queued', 'queued'],
    );
    const s2Attempts = afterRequeue.attempts.filter((a) => a.stage_run_id === s2!.stage_run_id);
    const s3Attempts = afterRequeue.attempts.filter((a) => a.stage_run_id === s3!.stage_run_id);
    assert.equal(s2Attempts[0]?.status, 'interrupted');
    assert.equal(s3Attempts[0]?.status, 'interrupted');
  });
});
