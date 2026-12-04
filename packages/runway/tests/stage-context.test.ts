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

test('Stage execution elastically mounts stage skill_refs, installed companion skills, and best-effort preflight without blocking on missing optional items', async (t) => {
  const env = createRunwayTestEnv();
  t.after(() => env.cleanup());

  const capturedRequests: StageExecutionRequest[] = [];
  class RequestRecorder extends RecordingExecutor {
    override async execute(request: StageExecutionRequest): Promise<ExecutionOutcome> {
      capturedRequests.push(request);
      return super.execute(request);
    }
  }
  const executor = new RequestRecorder('recorder-elastic');
  env.registry.register(executor);

  const agentRoot = path.join(env.tmpDir, 'elastic-agent');
  fs.mkdirSync(path.join(agentRoot, 'agent', 'primary_skill'), { recursive: true });
  fs.mkdirSync(path.join(agentRoot, 'agent', 'professional_skills', 'draft-pro'), { recursive: true });
  fs.mkdirSync(path.join(agentRoot, 'scripts'), { recursive: true });
  fs.writeFileSync(path.join(agentRoot, 'agent', 'primary_skill', 'SKILL.md'), '---\nname: elastic-agent\n---\n');
  fs.writeFileSync(path.join(agentRoot, 'agent', 'professional_skills', 'draft-pro', 'SKILL.md'), '---\nname: draft-pro\n---\n');
  fs.writeFileSync(path.join(agentRoot, 'scripts', 'preflight.mjs'), 'process.stdout.write("{\\"canon_terms\\": 12}");\n');
  fs.writeFileSync(path.join(agentRoot, 'stages.json'), JSON.stringify({
    stages: [
      {
        stage_id: 'draft',
        role: 'producer',
        skill_refs: [
          'agent/professional_skills/draft-pro/SKILL.md',
          'agent/professional_skills/missing-optional/SKILL.md',
        ],
        scholar_skill_ids: ['medical-manuscript-writing', 'non-existent-scholar-skill'],
        preflight_command: [process.execPath, 'scripts/preflight.mjs'],
      },
      {
        stage_id: 'failing-preflight-stage',
        preflight_command: [process.execPath, 'scripts/does-not-exist.mjs'],
      },
    ],
  }));

  const agentManifest = parsePackageManifestV2({
    schema_version: 'opl.package.v2',
    identity: {
      id: 'elastic-agent', version: '1.0.0', intent: 'agent', publisher: 'opl',
      name: { 'en-US': 'Elastic', 'zh-CN': 'Elastic' },
      summary: { 'en-US': 'Elastic Agent', 'zh-CN': 'Elastic Agent' },
    },
    provides: {
      agent: { stages_ref: './stages.json' },
      skills: [{ id: 'elastic-agent', path: './agent/primary_skill' }],
    },
  });
  env.packStore.upsertInstalledPackage({
    manifest: agentManifest, install_path: agentRoot, origin: 'local_dev', install_mode: 'dev_link',
    content_digest: 'sha256:elastic-agent', enabled: true,
  });

  const realAgentRoot = fs.realpathSync(agentRoot);
  const taskNoDep = env.store.createTask({
    workspace_id: env.workspaceId,
    agent_id: 'elastic-agent',
    title: 'Standalone Floor Run',
    goal_prompt: 'Write draft without optional companion packages',
    stages: [
      { stage_id: 'draft', executor_id: executor.executorId },
      { stage_id: 'failing-preflight-stage', executor_id: executor.executorId },
    ],
  });
  const res1 = await env.runtime.runNextStage(taskNoDep.task_id);
  assert.equal(res1?.stage_run.status, 'completed');
  assert.ok(capturedRequests[0]?.skill_dirs.includes(path.join(realAgentRoot, 'agent', 'primary_skill')));
  assert.ok(capturedRequests[0]?.skill_dirs.includes(path.join(realAgentRoot, 'agent', 'professional_skills', 'draft-pro')));
  assert.equal(enclosedBody(capturedRequests[0]?.prompt ?? '', 'opl_stage_preflight'), '{"canon_terms": 12}');

  const res2 = await env.runtime.runNextStage(taskNoDep.task_id);
  assert.equal(res2?.stage_run.status, 'completed');
  assert.ok(!(capturedRequests[1]?.prompt ?? '').includes('<opl_stage_preflight>'));

  const scholarRoot = path.join(env.tmpDir, 'mas-scholar-skills');
  fs.mkdirSync(path.join(scholarRoot, 'skills', 'medical-manuscript-writing'), { recursive: true });
  fs.writeFileSync(path.join(scholarRoot, 'skills', 'medical-manuscript-writing', 'SKILL.md'), '---\nname: medical-manuscript-writing\n---\n');
  const scholarManifest = parsePackageManifestV2({
    schema_version: 'opl.package.v2',
    identity: {
      id: 'mas-scholar-skills', version: '0.2.37', intent: 'extension', publisher: 'opl',
      name: { 'en-US': 'Scholar', 'zh-CN': 'Scholar' },
      summary: { 'en-US': 'Scholar Skills', 'zh-CN': 'Scholar Skills' },
    },
    provides: {
      skills: [{ id: 'medical-manuscript-writing', path: './skills/medical-manuscript-writing' }],
    },
  });
  env.packStore.upsertInstalledPackage({
    manifest: scholarManifest, install_path: scholarRoot, origin: 'local_dev', install_mode: 'dev_link',
    content_digest: 'sha256:scholar', enabled: true,
  });

  const realScholarRoot = fs.realpathSync(scholarRoot);
  const taskWithDep = env.store.createTask({
    workspace_id: env.workspaceId,
    agent_id: 'elastic-agent',
    title: 'Enriched Ceiling Run',
    goal_prompt: 'Write draft with installed companion skills',
    stages: [{ stage_id: 'draft', executor_id: executor.executorId }],
  });
  const res3 = await env.runtime.runNextStage(taskWithDep.task_id);
  assert.equal(res3?.stage_run.status, 'completed');
  assert.ok(capturedRequests[2]?.skill_dirs.includes(path.join(realScholarRoot, 'skills', 'medical-manuscript-writing')));
});
