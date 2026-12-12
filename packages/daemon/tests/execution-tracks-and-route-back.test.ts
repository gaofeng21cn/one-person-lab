import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import type { ExecutionOutcome, ExecutorAdapter, ExecutorEvent, StageExecutionRequest } from '@opl/runway';
import { connectTestRpc, createDaemonSandbox, writeMinimalV2Package, type DaemonSandbox } from './helpers/sandbox.ts';

const sandboxes: DaemonSandbox[] = [];

afterEach(async () => {
  while (sandboxes.length > 0) {
    await sandboxes.pop()!.cleanup();
  }
});

class LoopbackTestExecutor implements ExecutorAdapter {
  readonly executorId = 'loopback-domain';
  readonly executedStageIds: string[] = [];
  #reviewCount = 0;
  #draftCount = 0;

  get capabilities() {
    return {
      executor_id: this.executorId,
      display_name: 'Loopback Domain Executor',
      supports_streaming: true,
      supports_session_resume: true,
      supports_reconcile_after_restart: false,
      supports_mcp_tools: true,
      supports_sandbox_modes: ['read-only' as const, 'workspace-write' as const],
      models: [],
    };
  }

  async healthCheck() {
    return { available: true };
  }

  async execute(req: StageExecutionRequest, _emit: (ev: ExecutorEvent) => void): Promise<ExecutionOutcome> {
    this.executedStageIds.push(req.stage_id);
    if (req.stage_id === 'manuscript_authoring') {
      this.#draftCount += 1;
      fs.mkdirSync(path.join(req.workspace_root, 'manuscript'), { recursive: true });
      fs.writeFileSync(
        path.join(req.workspace_root, 'manuscript', 'section.md'),
        `# Discussion Draft v${this.#draftCount}\n`,
        'utf8',
      );
      return { status: 'succeeded', session_ref: `author-${this.#draftCount}`, artifact_refs: [] };
    }

    if (req.stage_id === 'review_and_quality_gate') {
      this.#reviewCount += 1;
      fs.mkdirSync(path.join(req.workspace_root, 'reviews'), { recursive: true });
      fs.mkdirSync(path.join(req.workspace_root, 'artifacts', 'closeout'), { recursive: true });
      fs.writeFileSync(
        path.join(req.workspace_root, 'reviews', 'review.json'),
        JSON.stringify({ round: this.#reviewCount }, null, 2),
        'utf8',
      );
      if (this.#reviewCount === 1) {
        fs.writeFileSync(
          path.join(req.workspace_root, 'artifacts', 'closeout', 'closeout.json'),
          JSON.stringify({
            surface_kind: 'stage_attempt_closeout_packet',
            status: 'route_back',
            route_impact: {
              stage_route_decision: {
                decision_kind: 'route_back',
                target_stage_id: 'manuscript_authoring',
                reason: 'missing_limitation_paragraph',
                summary: 'Add study limitation paragraph to discussion section.',
              },
            },
          }),
          'utf8',
        );
      } else {
        fs.writeFileSync(
          path.join(req.workspace_root, 'artifacts', 'closeout', 'closeout.json'),
          JSON.stringify({
            surface_kind: 'stage_attempt_closeout_packet',
            status: 'completed',
            review_verdict: 'pass',
            resolves_debt_ids: ['rb-manuscript_authoring-r1'],
            summary: 'Discussion section v2 approved.',
          }),
          'utf8',
        );
      }
      return { status: 'succeeded', session_ref: `review-${this.#reviewCount}`, artifact_refs: [] };
    }

    if (req.stage_id === 'finalize_and_publication_handoff') {
      fs.mkdirSync(path.join(req.workspace_root, 'handoff'), { recursive: true });
      fs.writeFileSync(path.join(req.workspace_root, 'handoff', 'ready.json'), '{"ok":true}\n', 'utf8');
      return { status: 'succeeded', artifact_refs: [] };
    }

    fs.mkdirSync(path.join(req.workspace_root, 'artifacts'), { recursive: true });
    fs.writeFileSync(path.join(req.workspace_root, 'artifacts', `${req.stage_id}.json`), '{"ok":true}\n', 'utf8');
    return { status: 'succeeded', artifact_refs: [] };
  }

  async reconcile() {
    return { state: 'lost' as const };
  }
}

describe('Daemon execution_tracks short-path dispatch & autonomous route_back background loop', () => {
  it('dispatches default and explicit execution_tracks and completes background route_back rework', async () => {
    const sb = createDaemonSandbox();
    sandboxes.push(sb);
    const srv = await sb.startInProcess();

    const executor = new LoopbackTestExecutor();
    srv.runtime.executorRegistry.register(executor);

    const pkgDir = path.join(sb.root, 'mas-dev-pkg');
    const stageIds = [
      'direction_and_route_selection',
      'baseline_and_evidence_setup',
      'bounded_analysis_campaign',
      'manuscript_authoring',
      'review_and_quality_gate',
      'finalize_and_publication_handoff',
    ];
    writeMinimalV2Package(pkgDir, {
      id: 'mas',
      version: '0.2.0',
      intent: 'agent',
      extraManifest: {
        provides: {
          skills: [{ id: 'mas', path: './skills/mas', exposure: 'default' }],
          agent: { stages_ref: './agent/stages/manifest.json' },
        },
      },
    });
    fs.mkdirSync(path.join(pkgDir, 'agent', 'stages'), { recursive: true });
    fs.mkdirSync(path.join(pkgDir, 'agent', 'prompts'), { recursive: true });
    for (const sid of stageIds) {
      fs.writeFileSync(path.join(pkgDir, 'agent', 'prompts', `${sid}.md`), `# ${sid}\n`, 'utf8');
    }
    fs.writeFileSync(
      path.join(pkgDir, 'agent', 'stages', 'manifest.json'),
      JSON.stringify({
        execution_tracks: {
          express_section_draft: ['manuscript_authoring', 'review_and_quality_gate'],
          full_research_campaign: stageIds,
        },
        stages: stageIds.map((sid) => ({
          stage_id: sid,
          stage_kind: sid === 'review_and_quality_gate' ? 'review' : 'creation',
          role: sid === 'review_and_quality_gate' ? 'reviewer' : 'producer',
          ...(sid === 'review_and_quality_gate'
            ? { review_write_domain: ['reviews', 'artifacts/review', 'artifacts/closeout'] }
            : {}),
          executor_id: executor.executorId,
          prompt_ref: `agent/prompts/${sid}.md`,
          ensures: [`${sid}_out`],
        })),
      }),
      'utf8',
    );
    await srv.runtime.linkPackage({ dir: pkgDir, syncCodex: false });

    const client = await connectTestRpc(sb.sessionPath);
    try {
      const ws = (await client.call('workspace.init', {
        root_path: sb.workspaceDir,
        name: 'MAS Track & Route-Back WS',
      })) as { workspace_id: string };

      // 1. Default full campaign queues all 6 stages
      const fullCreated = (await client.call('runway.task.create', {
        workspace_id: ws.workspace_id,
        agent_id: 'mas',
        title: 'Cohort Survival Study',
        goal_prompt: 'Investigate beta-blocker association with 1-year mortality in ICU cohort',
        auto_start: false,
      })) as {
        stage_runs: Array<{ stage_id: string }>;
        execution_track: { track_id: string; selection_source: string };
      };
      assert.equal(fullCreated.stage_runs.length, 6);
      assert.equal(fullCreated.execution_track.track_id, 'full_research_campaign');
      assert.equal(fullCreated.execution_track.selection_source, 'default_full');

      // 2. Intent-matched short path ("撰写指定论文段落") automatically queues 2 stages AND runs route_back rework loop to completion
      const shortCreated = (await client.call('runway.task.create', {
        workspace_id: ws.workspace_id,
        agent_id: 'mas',
        title: '撰写指定论文段落',
        execution_track: 'express_section_draft',
        goal_prompt: '基于已有统计结果直接起草讨论段并完成独立质量评审',
        auto_start: true,
      })) as {
        task_id: string;
        stage_runs: Array<{ stage_id: string }>;
        execution_track: { track_id: string; selection_source: string };
      };
      assert.equal(shortCreated.stage_runs.length, 2);
      assert.deepEqual(
        shortCreated.stage_runs.map((s) => s.stage_id),
        ['manuscript_authoring', 'review_and_quality_gate'],
      );
      assert.equal(shortCreated.execution_track.track_id, 'express_section_draft');
      assert.equal(shortCreated.execution_track.selection_source, 'explicit_track');

      // Wait for background loop to finish route_back rework (authoring v1 -> review r1 route_back -> authoring v2 -> review r2 pass)
      const deadline = Date.now() + 5_000;
      let latestTask = (await client.call('runway.task.get', { task_id: shortCreated.task_id })) as {
        status: string;
        stage_runs: Array<{ stage_id: string; status: string }>;
        attempts: Array<{ role: string; status: string }>;
      };
      while (latestTask.status === 'active' && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 25));
        latestTask = (await client.call('runway.task.get', { task_id: shortCreated.task_id })) as typeof latestTask;
      }

      assert.equal(latestTask.status, 'completed');
      assert.deepEqual(executor.executedStageIds, [
        'manuscript_authoring',
        'review_and_quality_gate',
        'manuscript_authoring',
        'review_and_quality_gate',
      ]);
      assert.equal(latestTask.attempts.length, 4);
      assert.equal(
        fs.readFileSync(path.join(sb.workspaceDir, 'manuscript', 'section.md'), 'utf8'),
        '# Discussion Draft v2\n',
      );

      // Verify Ledger integrity over RPC
      const verified = (await client.call('ledger.verify', {
        task_id: shortCreated.task_id,
        check_file_hashes: true,
      })) as { ok: boolean };
      assert.equal(verified.ok, true);
    } finally {
      await client.close();
    }
  });
});
