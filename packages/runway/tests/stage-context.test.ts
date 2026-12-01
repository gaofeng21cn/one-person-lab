import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { parsePackageManifestV2 } from '@opl/pack';
import {
  RunwayError,
  resolveStageContext,
  type ExecutorAdapter,
  type ExecutorCapabilities,
  type ExecutorEvent,
  type ExecutionOutcome,
  type ReconcileResult,
  type StageExecutionRequest,
} from '../src/index.ts';
import { createRunwayTestEnv, type RunwayTestEnv } from './helpers/test-db.ts';

class RecordingAdapter implements ExecutorAdapter {
  readonly prompts: string[] = [];
  readonly capabilities: ExecutorCapabilities = {
    executor_id: 'recorder',
    display_name: 'Recording executor',
    supports_streaming: false,
    supports_session_resume: false,
    supports_reconcile_after_restart: false,
    supports_mcp_tools: false,
    supports_sandbox_modes: ['workspace-write', 'read-only'],
    models: [],
  };

  async healthCheck() {
    return { available: true };
  }

  async execute(
    req: StageExecutionRequest,
    _emit: (ev: ExecutorEvent) => void,
    _signal: AbortSignal,
  ): Promise<ExecutionOutcome> {
    this.prompts.push(req.prompt);
    return { status: 'succeeded', artifact_refs: [] };
  }

  async reconcile(): Promise<ReconcileResult> {
    return { state: 'lost' };
  }
}

function sha256Hex(content: string): string {
  return crypto.createHash('sha256').update(content, 'utf8').digest('hex');
}

function writeAgentPackage(
  env: RunwayTestEnv,
  files: Readonly<Record<string, string>>,
  stages: readonly Record<string, unknown>[],
): { readonly pkgDir: string; readonly agentId: string } {
  const pkgDir = path.join(env.tmpDir, 'agent-pack');
  fs.mkdirSync(path.join(pkgDir, 'agent', 'stages'), { recursive: true });
  for (const [rel, content] of Object.entries(files)) {
    const target = path.join(pkgDir, rel);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, content);
  }
  fs.writeFileSync(
    path.join(pkgDir, 'agent', 'stages', 'manifest.json'),
    JSON.stringify({ surface_kind: 'test', stages }, null, 2),
  );
  env.packStore.upsertInstalledPackage({
    manifest: parsePackageManifestV2({
      schema_version: 'opl.package.v2',
      identity: {
        id: 'stage-context-agent',
        version: '1.0.0',
        intent: 'agent',
        name: { 'en-US': 'Stage context agent', 'zh-CN': 'Stage context agent' },
        summary: { 'en-US': 'test', 'zh-CN': 'test' },
        publisher: 'opl',
      },
      provides: { agent: { stages_ref: './agent/stages/manifest.json' } },
    }),
    origin: 'local_dev',
    install_mode: 'dev_link',
    install_path: pkgDir,
    content_digest: 'sha256:stage-context-agent',
    enabled: true,
  });
  return { pkgDir, agentId: 'stage-context-agent' };
}

function createTask(env: RunwayTestEnv, agentId: string, stageId = 'stage-a'): string {
  const bundle = env.store.createTask({
    workspace_id: env.workspaceId,
    agent_id: agentId,
    title: 'Stage context',
    goal_prompt: 'Exercise declared Stage content hydration',
    stages: [{ stage_id: stageId, executor_id: 'recorder' }],
  });
  return bundle.task_id;
}

test('Stage prompt embeds the declared prompt and policy bodies, not just refs', async (t) => {
  const env = createRunwayTestEnv();
  t.after(() => env.cleanup());
  const adapter = new RecordingAdapter();
  env.registry.register(adapter);

  const { agentId } = writeAgentPackage(
    env,
    {
      'agent/prompts/stage-a.md': '# Stage A prompt\nOnly the declared stage prompt body lives here.\n',
      'agent/policies/stage-a-policy.md': 'Policy sentinel: never widen the declared Stage authority.\n',
    },
    [{
      stage_id: 'stage-a',
      executor_id: 'recorder',
      prompt_ref: 'agent/prompts/stage-a.md',
      policy_ref: 'agent/policies/stage-a-policy.md',
    }],
  );

  const taskId = createTask(env, agentId);
  const result = await env.runtime.runNextStage(taskId);
  assert.equal(result?.stage_run.status, 'completed');
  const prompt = adapter.prompts.at(-1) ?? '';

  assert.ok(prompt.includes('Only the declared stage prompt body lives here.'));
  assert.ok(prompt.includes('Policy sentinel: never widen the declared Stage authority.'));

  // The bodies are not just paths: each block carries its identity and size.
  for (const ref of ['agent/prompts/stage-a.md', 'agent/policies/stage-a-policy.md']) {
    assert.ok(prompt.includes(`ref=${ref}`), `missing ref identity for ${ref}`);
  }
  assert.ok(prompt.includes(`sha256=${sha256Hex('Policy sentinel: never widen the declared Stage authority.\n')}`));
  assert.ok(prompt.includes('integrity=unbound'));
  assert.ok(prompt.includes('<opl_stage_prompt>'));
  assert.ok(prompt.includes('</opl_stage_policy>'));
});

test('A Stage without prompt/policy refs keeps running with the base handoff prompt', async (t) => {
  const env = createRunwayTestEnv();
  t.after(() => env.cleanup());
  const adapter = new RecordingAdapter();
  env.registry.register(adapter);

  const { agentId } = writeAgentPackage(
    env,
    {
      'agent/professional_skills/stage-a/SKILL.md': 'Skill sentinel.\n',
      'agent/knowledge/stage-a-knowledge.md': 'Knowledge sentinel.\n',
    },
    [{
      stage_id: 'stage-a',
      executor_id: 'recorder',
      skill_refs: ['agent/professional_skills/stage-a/SKILL.md'],
      knowledge_refs: ['agent/knowledge/stage-a-knowledge.md'],
    }],
  );

  const taskId = createTask(env, agentId);
  const result = await env.runtime.runNextStage(taskId);
  assert.equal(result?.stage_run.status, 'completed');
  const prompt = adapter.prompts.at(-1) ?? '';
  assert.ok(prompt.includes('Goal: Exercise declared Stage content hydration'));
  assert.ok(!prompt.includes('opl_stage_prompt'));
  assert.ok(!prompt.includes('Skill sentinel.'));
  assert.ok(!prompt.includes('Knowledge sentinel.'));
});

test('A missing declared body fails closed before the Stage starts', async (t) => {
  const env = createRunwayTestEnv();
  t.after(() => env.cleanup());
  const adapter = new RecordingAdapter();
  env.registry.register(adapter);

  const { agentId } = writeAgentPackage(
    env,
    { 'agent/prompts/stage-a.md': '# Stage A prompt\n' },
    [{
      stage_id: 'stage-a',
      executor_id: 'recorder',
      prompt_ref: 'agent/prompts/stage-a.md',
      policy_ref: 'agent/policies/stage-a-policy.md',
    }],
  );

  const taskId = createTask(env, agentId);
  await assert.rejects(
    () => env.runtime.runNextStage(taskId),
    (error: unknown) => {
      assert.ok(error instanceof RunwayError);
      assert.equal(error.code, 'STAGE_CONTEXT_INVALID');
      assert.equal(error.details.failure_code, 'stage_context_ref_missing');
      assert.equal(error.details.stage_id, 'stage-a');
      assert.equal(error.details.ref, 'agent/policies/stage-a-policy.md');
      return true;
    },
  );
  const bundle = env.store.getTask(taskId);
  assert.equal(bundle.attempts.length, 0);
  assert.equal(bundle.stage_runs[0]?.status, 'queued');
  assert.equal(adapter.prompts.length, 0);
});

test('A ref escaping the package root fails closed', async (t) => {
  const env = createRunwayTestEnv();
  t.after(() => env.cleanup());
  const adapter = new RecordingAdapter();
  env.registry.register(adapter);

  const { agentId, pkgDir } = writeAgentPackage(
    env,
    {},
    [{
      stage_id: 'stage-a',
      executor_id: 'recorder',
      prompt_ref: '../outside.md',
    }],
  );
  fs.writeFileSync(path.join(pkgDir, 'outside.md'), 'escaped body\n');

  const taskId = createTask(env, agentId);
  await assert.rejects(
    () => env.runtime.runNextStage(taskId),
    (error: unknown) => {
      assert.ok(error instanceof RunwayError);
      assert.equal(error.details.failure_code, 'stage_context_ref_unsafe');
      return true;
    },
  );
  assert.equal(env.store.getTask(taskId).attempts.length, 0);
  assert.equal(adapter.prompts.length, 0);
});

test('A declared digest mismatch fails closed instead of trusting the bytes', async (t) => {
  const env = createRunwayTestEnv();
  t.after(() => env.cleanup());
  const adapter = new RecordingAdapter();
  env.registry.register(adapter);

  const wrong = 'f'.repeat(64);
  const { agentId } = writeAgentPackage(
    env,
    { 'agent/prompts/stage-a.md': '# Stage A prompt\n' },
    [{
      stage_id: 'stage-a',
      executor_id: 'recorder',
      prompt_ref: `agent/prompts/stage-a.md@sha256:${wrong}`,
    }],
  );

  const taskId = createTask(env, agentId);
  await assert.rejects(
    () => env.runtime.runNextStage(taskId),
    (error: unknown) => {
      assert.ok(error instanceof RunwayError);
      assert.equal(error.details.failure_code, 'stage_context_digest_mismatch');
      assert.equal(error.details.expected_sha256, wrong);
      assert.equal(error.details.actual_sha256, sha256Hex('# Stage A prompt\n'));
      return true;
    },
  );
  assert.equal(adapter.prompts.length, 0);
});

test('A content-addressed ref is verified against the installed package content bindings', async (t) => {
  const env = createRunwayTestEnv();
  t.after(() => env.cleanup());
  const adapter = new RecordingAdapter();
  env.registry.register(adapter);

  const body = 'Bound content sentinel: this body is addressed by its own SHA-256.\n';
  const digest = sha256Hex(body);
  const blobPath = `content/prompt/${digest}.blob`;
  fs.mkdirSync(path.join(env.tmpDir, 'agent-pack', 'content', 'prompt'), { recursive: true });
  fs.mkdirSync(path.join(env.tmpDir, 'agent-pack', 'contracts'), { recursive: true });
  fs.writeFileSync(path.join(env.tmpDir, 'agent-pack', blobPath), body);
  fs.writeFileSync(
    path.join(env.tmpDir, 'agent-pack', 'contracts', 'resource-lock.json'),
    JSON.stringify({
      resources: [{
        kind: 'prompt',
        declared_ref: `opl-content://sha256/${digest}`,
        immutable_ref: `opl-content://sha256/${digest}`,
        sha256: `sha256:${digest}`,
        byte_size: Buffer.byteLength(body),
        pack_path: blobPath,
      }],
    }),
  );

  const { agentId, pkgDir } = writeAgentPackage(
    env,
    {},
    [{
      stage_id: 'stage-a',
      executor_id: 'recorder',
      prompt_ref: `opl-content://sha256/${digest}`,
    }],
  );
  assert.ok(fs.existsSync(path.join(pkgDir, blobPath)));

  const taskId = createTask(env, agentId);
  const result = await env.runtime.runNextStage(taskId);
  assert.equal(result?.stage_run.status, 'completed');
  const prompt = adapter.prompts.at(-1) ?? '';
  assert.ok(prompt.includes('Bound content sentinel: this body is addressed by its own SHA-256.'));
  assert.ok(prompt.includes('integrity=digest_verified'));
  assert.ok(prompt.includes(`sha256=${digest}`));
});

test('resolveStageContext reports unbound integrity when the package has no per-file digest', () => {
  const env = createRunwayTestEnv();
  try {
    const { pkgDir } = writeAgentPackage(
      env,
      { 'agent/prompts/stage-a.md': 'Body without a declared digest.\n' },
      [{ stage_id: 'stage-a', executor_id: 'recorder', prompt_ref: 'agent/prompts/stage-a.md' }],
    );
    const bundle = resolveStageContext({
      installPath: pkgDir,
      stagesRef: './agent/stages/manifest.json',
      stageId: 'stage-a',
    });
    assert.ok(bundle);
    assert.equal(bundle.prompt?.integrity, 'unbound');
    assert.equal(bundle.prompt?.expected_sha256, undefined);
    assert.equal(bundle.prompt?.sha256, sha256Hex('Body without a declared digest.\n'));
  } finally {
    env.cleanup();
  }
});
