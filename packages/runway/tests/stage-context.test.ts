import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { parsePackageManifestV2 } from '@opl/pack';
import {
  RunwayError,
  type ExecutorAdapter,
  type ExecutionOutcome,
  type StageExecutionRequest,
} from '../src/index.ts';
import { createRunwayTestEnv, type RunwayTestEnv } from './helpers/test-db.ts';

class RecordingExecutor implements ExecutorAdapter {
  readonly prompts: string[] = [];

  readonly executorId: string;

  constructor(executorId: string) {
    this.executorId = executorId;
  }

  get capabilities() {
    return {
      executor_id: this.executorId,
      display_name: 'Recording executor',
      supports_streaming: false,
      supports_session_resume: false,
      supports_reconcile_after_restart: false,
      supports_mcp_tools: false,
      supports_sandbox_modes: ['workspace-write' as const],
      models: [],
    };
  }

  async healthCheck() {
    return { available: true };
  }

  async execute(request: StageExecutionRequest): Promise<ExecutionOutcome> {
    this.prompts.push(request.prompt);
    return { status: 'succeeded', artifact_refs: [] };
  }

  async reconcile() {
    return { state: 'lost' as const };
  }
}

function createStageFixture(
  env: RunwayTestEnv,
  executor: RecordingExecutor,
  refs: Record<string, unknown>,
) {
  const root = path.join(env.tmpDir, 'agent-package');
  fs.mkdirSync(root);
  fs.writeFileSync(path.join(root, 'stages.json'), JSON.stringify({
    stages: [{ stage_id: 'test-stage', ...refs }],
  }));
  const agentId = 'test-agent';
  const manifest = parsePackageManifestV2({
    schema_version: 'opl.package.v2',
    identity: {
      id: agentId, version: '1.0.0', intent: 'agent', publisher: 'opl',
      name: { 'en-US': 'Test', 'zh-CN': 'Test' },
      summary: { 'en-US': 'Test Agent', 'zh-CN': 'Test Agent' },
    },
    provides: { agent: { stages_ref: './stages.json' } },
  });
  env.packStore.upsertInstalledPackage({
    manifest, install_path: root, origin: 'local_dev', install_mode: 'dev_link',
    content_digest: 'sha256:test-stage-context', enabled: true,
  });
  env.registry.register(executor);
  const makeTask = () => env.store.createTask({
    workspace_id: env.workspaceId, agent_id: agentId, title: 'Test Stage', goal_prompt: 'Stage goal',
    stages: [{ stage_id: 'test-stage', executor_id: executor.executorId }],
  });
  return { root, makeTask };
}

function enclosedBody(prompt: string, tag: string): string {
  const opening = `<${tag}>\n`;
  const closing = `\n</${tag}>`;
  const index = prompt.indexOf(opening);
  assert.notEqual(index, -1);
  const start = index + opening.length;
  const end = prompt.indexOf(closing, start);
  assert.notEqual(end, -1);
  return prompt.slice(start, end);
}

test('Stage execution keeps exact body bytes and the override retains Package policy', async (t) => {
  const env = createRunwayTestEnv();
  t.after(() => env.cleanup());
  const executor = new RecordingExecutor('recorder');
  const { root, makeTask } = createStageFixture(env, executor, {
    prompt_ref: 'prompt.md', policy_ref: 'policy.md', skill_refs: ['skill.md'],
  });
  const promptBody = 'Stage prompt\r\n  \n';
  const policyBody = 'Stage policy\n\n';
  fs.writeFileSync(path.join(root, 'prompt.md'), promptBody);
  fs.writeFileSync(path.join(root, 'policy.md'), policyBody);
  fs.writeFileSync(path.join(root, 'skill.md'), 'Unrelated Skill body');

  const normal = await env.runtime.runNextStage(makeTask().task_id);
  assert.equal(normal?.stage_run.status, 'completed');
  const prompt = executor.prompts[0] ?? '';
  assert.equal(enclosedBody(prompt, 'opl_stage_prompt'), promptBody);
  assert.equal(enclosedBody(prompt, 'opl_stage_policy'), policyBody);
  const hash = crypto.createHash('sha256').update(promptBody).digest('hex');
  assert.match(prompt, new RegExp(`sha256=${hash}.*integrity=unbound`));
  assert.ok(!prompt.includes('Unrelated Skill body'));

  await env.runtime.runNextStage(makeTask().task_id, { prompt_override: 'Caller prompt' });
  const override = executor.prompts[1] ?? '';
  assert.ok(override.startsWith('Caller prompt'));
  assert.ok(!override.includes('opl_stage_prompt'));
  assert.equal(enclosedBody(override, 'opl_stage_policy'), policyBody);
});

test('Antigravity and Codex both allow large hydrated prompts and empty prompt files while rejecting NUL bytes', async (t) => {
  for (const executorId of ['antigravity', 'codex']) {
    const env = createRunwayTestEnv();
    t.after(() => env.cleanup());
    const executor = new RecordingExecutor(executorId);
    const { root, makeTask } = createStageFixture(env, executor, { prompt_ref: 'prompt.md' });
    const body = '界'.repeat(40 * 1024);
    fs.writeFileSync(path.join(root, 'prompt.md'), body);
    const task = makeTask();
    await env.runtime.runNextStage(task.task_id);
    assert.equal(enclosedBody(executor.prompts[0] ?? '', 'opl_stage_prompt'), body);

    fs.writeFileSync(path.join(root, 'prompt.md'), '');
    const emptyTask = makeTask();
    await env.runtime.runNextStage(emptyTask.task_id);
    assert.equal(enclosedBody(executor.prompts[1] ?? '', 'opl_stage_prompt'), '');

    if (executorId === 'antigravity') {
      fs.writeFileSync(path.join(root, 'prompt.md'), 'before\0after');
      const nulTask = makeTask();
      await assert.rejects(
        env.runtime.runNextStage(nulTask.task_id),
        error => error instanceof RunwayError
          && error.code === 'STAGE_CONTEXT_INVALID'
          && error.details.failure_code === 'stage_context_prompt_not_supported',
      );
      const blocked = env.store.getTask(nulTask.task_id);
      assert.equal(blocked.stage_runs[0]?.status, 'human_gate');
      assert.equal(blocked.attempts.length, 0);
    }
  }
});
