import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { connectTestRpc, createDaemonSandbox, writeMinimalV2Package } from './helpers/sandbox.ts';

test('a background Stage start exposes a missing declared policy before any Attempt and can retry', async (t) => {
  const sandbox = createDaemonSandbox();
  t.after(() => sandbox.cleanup());
  const server = await sandbox.startInProcess();
  const rpc = await connectTestRpc(sandbox.sessionPath, 'opl_app', '2.0');
  t.after(() => rpc.close());

  const workspace = await rpc.call('workspace.init', {
    root_path: sandbox.workspaceDir, name: 'Stage admission fixture',
  }) as { workspace_id: string };
  const packageDir = writeMinimalV2Package(path.join(sandbox.root, 'stage-agent'), {
    id: 'stage-agent', intent: 'agent',
    extraManifest: { provides: { agent: { stages_ref: 'stages.json' } } },
  });
  fs.writeFileSync(path.join(packageDir, 'stages.json'), JSON.stringify({
    stages: [{ id: 'intake', executor: 'codex', model: 'gpt-5-codex', policy_ref: 'intake-policy.md' }],
  }));
  await rpc.call('pack.link', { dir: packageDir });
  const created = await rpc.call('runway.task.create', {
    workspace_id: workspace.workspace_id,
    agent_id: 'stage-agent',
    title: 'Test admission',
    goal_prompt: 'Exercise the Stage admission path',
  }) as { task_id: string; stage_runs: { stage_id: string; executor_id: string; model_id: string }[] };
  assert.equal(created.stage_runs[0]?.stage_id, 'intake');
  assert.equal(created.stage_runs[0]?.executor_id, 'codex');
  assert.equal(created.stage_runs[0]?.model_id, 'gpt-5-codex');
  const accepted = await rpc.call('runway.stage.start', {
    task_id: created.task_id, stage_id: 'intake',
  }) as { started: boolean; stage_run_id: string };
  assert.equal(accepted.started, true);

  await server.runtime.launchNextStageInBackground(created.task_id);
  const blocked = await rpc.call('runway.task.get', { task_id: created.task_id }) as {
    status: string; stage_runs: { status: string; human_gate_json: string }[]; attempts: object[];
  };
  assert.equal(blocked.status, 'awaiting_human');
  assert.equal(blocked.stage_runs[0]?.status, 'human_gate');
  assert.equal(blocked.attempts.length, 0);
  assert.equal(JSON.parse(blocked.stage_runs[0]!.human_gate_json).failure_code, 'stage_context_ref_missing');
  const ledger = await rpc.call('ledger.timeline', {
    task_id: created.task_id, entry_kind: 'typed_blocker',
  }) as { entries: { attempt_id: string | null; payload: { code: string } }[] };
  assert.equal(ledger.entries.length, 1);
  assert.equal(ledger.entries[0]?.attempt_id, null);
  assert.equal(ledger.entries[0]?.payload.code, 'stage_context_ref_missing');

  const policyMarker = 'Reply using the intake policy.';
  fs.writeFileSync(path.join(packageDir, 'intake-policy.md'), `${policyMarker}\n${'x'.repeat(128 * 1024)}`);
  await rpc.call('runway.humanGate.resolve', { stage_run_id: accepted.stage_run_id, decision: 'retry_stage' });
  const resumed = await rpc.call('runway.stage.start', {
    stage_run_id: accepted.stage_run_id, await_completion: true,
  }) as { stage_run: { status: string } };
  assert.equal(resumed.stage_run.status, 'completed');

  const plain = await rpc.call('runway.task.create', {
    workspace_id: workspace.workspace_id,
    title: 'Plain Stage',
    goal_prompt: 'Exercise default transport',
    stages: [{ stage_id: 'plain', executor_id: 'codex' }],
  }) as { task_id: string };
  await rpc.call('runway.stage.start', {
    task_id: plain.task_id, stage_id: 'plain', await_completion: true,
  });

  const invocations = fs.readFileSync(path.join(sandbox.stubLogDir, 'codex.jsonl'), 'utf8').trim().split('\n')
    .map(line => JSON.parse(line) as { event: string; subcommand: string; argv: string[]; usedStdin: boolean; stdin_preview: string })
    .filter(entry => entry.event === 'invocation' && entry.subcommand === 'exec');
  assert.equal(invocations.length, 2);
  assert.equal(invocations[0]?.argv.at(-1), '-');
  assert.equal(invocations[0]?.usedStdin, true);
  assert.match(invocations[0]?.stdin_preview ?? '', /Goal: Exercise the Stage admission path/);
  assert.equal(invocations[1]?.usedStdin, false);
  assert.match(invocations[1]?.argv.at(-1) ?? '', /Goal: Exercise default transport/);
});
