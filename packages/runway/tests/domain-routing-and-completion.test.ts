import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { queryArtifacts, queryDebts, queryReceipts, queryTimeline, verifyTaskLineage } from '@opl/ledger';
import { parsePackageManifestV2 } from '@opl/pack';
import {
  RunwayError,
  type ExecutionOutcome,
  type ExecutorAdapter,
  type ExecutorEvent,
  type ExecutorReconcileRef,
  type ReconcileResult,
  type StageExecutionRequest,
} from '../src/index.ts';
import { createRunwayTestEnv, type RunwayTestEnv } from './helpers/test-db.ts';

class ScriptedDomainExecutor implements ExecutorAdapter {
  readonly executorId: string;
  readonly requests: StageExecutionRequest[] = [];
  #handler: (
    req: StageExecutionRequest,
    emit: (ev: ExecutorEvent) => void,
    signal: AbortSignal,
  ) => Promise<ExecutionOutcome>;
  #reconciler?: (ref: ExecutorReconcileRef) => Promise<ReconcileResult>;

  constructor(
    executorId: string,
    handler: (
      req: StageExecutionRequest,
      emit: (ev: ExecutorEvent) => void,
      signal: AbortSignal,
    ) => Promise<ExecutionOutcome>,
    reconciler?: (ref: ExecutorReconcileRef) => Promise<ReconcileResult>,
  ) {
    this.executorId = executorId;
    this.#handler = handler;
    this.#reconciler = reconciler;
  }

  get capabilities() {
    return {
      executor_id: this.executorId,
      display_name: 'Scripted Domain Executor',
      supports_streaming: true,
      supports_session_resume: true,
      supports_reconcile_after_restart: true,
      supports_mcp_tools: true,
      supports_sandbox_modes: ['read-only' as const, 'workspace-write' as const],
      models: [],
    };
  }

  async healthCheck() {
    return { available: true };
  }

  async execute(
    request: StageExecutionRequest,
    onEvent: (event: ExecutorEvent) => void,
    signal: AbortSignal,
  ): Promise<ExecutionOutcome> {
    this.requests.push(request);
    return await this.#handler(request, onEvent, signal);
  }

  async reconcile(ref: ExecutorReconcileRef): Promise<ReconcileResult> {
    if (this.#reconciler) return await this.#reconciler(ref);
    return { state: 'lost' };
  }
}

function registerMasLikeAgent(
  env: RunwayTestEnv,
  executorId: string,
  options: { readonly maxRouteBackRounds?: number; readonly allowBackward?: boolean } = {},
) {
  const pkgRoot = path.join(env.tmpDir, 'mas-package');
  fs.mkdirSync(path.join(pkgRoot, 'agent', 'stages'), { recursive: true });
  fs.mkdirSync(path.join(pkgRoot, 'agent', 'prompts'), { recursive: true });
  const stageIds = [
    'direction_and_route_selection',
    'baseline_and_evidence_setup',
    'bounded_analysis_campaign',
    'manuscript_authoring',
    'review_and_quality_gate',
    'finalize_and_publication_handoff',
  ];
  for (const sid of stageIds) {
    fs.writeFileSync(path.join(pkgRoot, 'agent', 'prompts', `${sid}.md`), `# Prompt for ${sid}\n`, 'utf8');
  }

  fs.writeFileSync(
    path.join(pkgRoot, 'agent', 'stages', 'manifest.json'),
    JSON.stringify(
      {
        surface_kind: 'mas_stage_manifest',
        version: '0.2.0',
        routing_policy: { allow_backward: options.allowBackward ?? true },
        progress_first_policy: {
          repairer_can_be_decisive_attempt: false,
          codex_may_advance_skip_repeat_reverse_or_route_back: true,
          quality_budget_exhaustion_status: 'completed_with_quality_debt',
          ...(options.maxRouteBackRounds !== undefined ? { max_route_back_rounds: options.maxRouteBackRounds } : {}),
        },
        execution_tracks: {
          express_section_draft: ['manuscript_authoring', 'review_and_quality_gate'],
          full_research_campaign: stageIds,
        },
        stages: [
          {
            stage_id: 'direction_and_route_selection',
            stage_kind: 'planning',
            role: 'producer',
            executor_id: executorId,
            prompt_ref: 'agent/prompts/direction_and_route_selection.md',
            ensures: ['artifacts/route.json'],
          },
          {
            stage_id: 'baseline_and_evidence_setup',
            stage_kind: 'source_preparation',
            role: 'producer',
            executor_id: executorId,
            prompt_ref: 'agent/prompts/baseline_and_evidence_setup.md',
            ensures: ['artifacts/evidence.json'],
          },
          {
            stage_id: 'bounded_analysis_campaign',
            stage_kind: 'execution',
            role: 'producer',
            executor_id: executorId,
            prompt_ref: 'agent/prompts/bounded_analysis_campaign.md',
            ensures: ['artifacts/analysis/results.json'],
          },
          {
            stage_id: 'manuscript_authoring',
            stage_kind: 'creation',
            role: 'producer',
            executor_id: executorId,
            prompt_ref: 'agent/prompts/manuscript_authoring.md',
            ensures: ['manuscript/draft.md'],
          },
          {
            stage_id: 'review_and_quality_gate',
            stage_kind: 'review',
            role: 'reviewer',
            review_write_domain: ['reviews', 'artifacts/review', 'artifacts/closeout', 'artifacts/research_trajectory'],
            executor_id: executorId,
            prompt_ref: 'agent/prompts/review_and_quality_gate.md',
            ensures: ['reviews/independent_review_packet.json'],
          },
          {
            stage_id: 'finalize_and_publication_handoff',
            stage_kind: 'packaging',
            role: 'producer',
            executor_id: executorId,
            prompt_ref: 'agent/prompts/finalize_and_publication_handoff.md',
            ensures: ['handoff/submission_manifest.json'],
          },
        ],
      },
      null,
      2,
    ),
    'utf8',
  );

  const manifest = parsePackageManifestV2({
    schema_version: 'opl.package.v2',
    identity: {
      id: 'mas',
      version: '0.2.0',
      intent: 'agent',
      publisher: 'opl',
      name: { 'en-US': 'Med Auto Science', 'zh-CN': 'Med Auto Science' },
      summary: { 'en-US': 'Medical research agent', 'zh-CN': '医学科研智能体' },
    },
    provides: {
      agent: { stages_ref: './agent/stages/manifest.json' },
    },
  });
  env.packStore.upsertInstalledPackage({
    manifest,
    install_path: pkgRoot,
    origin: 'local_dev',
    install_mode: 'dev_link',
    content_digest: 'sha256:mas-test',
    enabled: true,
  });

  return stageIds;
}

test('P0-1: zero-deliverable producer execution never falsely completes MAS stages and materializes a verifiable diagnostic artifact', async (t) => {
  const env = createRunwayTestEnv({ attemptArtifactDir: 'attempt-artifacts' });
  t.after(() => env.cleanup());

  const executor = new ScriptedDomainExecutor('mas-zero', async () => ({
    status: 'succeeded',
    summary_text: 'Process exited 0 without writing any research files.',
    artifact_refs: [],
  }));
  env.registry.register(executor);
  const stageIds = registerMasLikeAgent(env, executor.executorId);

  const task = env.store.createTask({
    workspace_id: env.workspaceId,
    agent_id: 'mas',
    title: 'MAS empty-output regression',
    goal_prompt: 'Run 6-stage MAS with file output disabled',
    stages: stageIds.map((stage_id) => ({ stage_id, executor_id: executor.executorId })),
  });

  const res = await env.runtime.runNextStage(task.task_id);
  assert.ok(res);
  assert.equal(res.stage_run.stage_id, 'direction_and_route_selection');
  assert.equal(res.stage_run.status, 'human_gate');
  assert.equal(res.task.status, 'awaiting_human');

  // Downstream stages must NOT be claimed while stage 1 is blocked on zero_deliverable_output
  const second = await env.runtime.runNextStage(task.task_id);
  assert.equal(second, null);

  // Zero false 'completed' owner_receipts
  const receipts = queryReceipts(env.db, { task_id: task.task_id });
  assert.equal(receipts.length, 0);

  // Materialized diagnostic artifact exists on disk, in Ledger, and passes verifyTaskLineage
  const artifacts = queryArtifacts(env.db, { task_id: task.task_id });
  assert.equal(artifacts.length, 1);
  assert.match(artifacts[0]!.payload.path, /^\.opl\/diagnostics\/direction_and_route_selection-.*\.no-output\.json$/);
  assert.equal(artifacts[0]!.payload.role, 'no_output_diagnostic');
  const absDiag = path.join(env.workspaceDir, artifacts[0]!.payload.path);
  assert.equal(fs.existsSync(absDiag), true);
  const parsedDiag = JSON.parse(fs.readFileSync(absDiag, 'utf8')) as { code: string; stage_id: string };
  assert.equal(parsedDiag.code, 'zero_deliverable_output');
  assert.equal(parsedDiag.stage_id, 'direction_and_route_selection');

  const lineage = verifyTaskLineage(env.db, task.task_id, {
    workspace_root: env.workspaceDir,
    check_file_hashes: true,
    attempt_artifact_root: env.attemptArtifactDir,
  });
  assert.equal(lineage.ok, true);
});

test('recovered review obeys routing policy, preserves earlier work and needs an explicit verdict', async t => {
  for (const mode of ['revision', 'disabled', 'no-verdict']) {
    const env = createRunwayTestEnv({ attemptArtifactDir: 'attempt-artifacts' });
    t.after(() => env.cleanup());
    const executor = new ScriptedDomainExecutor('recovered-review', async req => {
      fs.writeFileSync(path.join(req.workspace_root, req.stage_id + '.txt'), 'progress');
      return { status: 'succeeded', artifact_refs: [] };
    }, async () => ({
      state: 'completed', outcome: {
        status: 'succeeded', artifact_refs: [],
        summary_text: mode === 'no-verdict' ? 'executor finished' : JSON.stringify({
          surface_kind: 'stage_attempt_closeout_packet', status: 'route_back',
          route_impact: { stage_route_decision: { decision_kind: 'route_back',
            target_stage_id: 'bounded_analysis_campaign', evidence_refs: ['manuscript_authoring.txt'] } },
        }),
      },
    }));
    env.registry.register(executor);
    registerMasLikeAgent(env, executor.executorId, { allowBackward: mode !== 'disabled' });
    const task = env.store.createTask({
      workspace_id: env.workspaceId, agent_id: 'mas', title: 'Reconcile ' + mode, goal_prompt: 'Test recovery',
      stages: ['baseline_and_evidence_setup', 'manuscript_authoring', 'review_and_quality_gate']
        .map(stage_id => ({ stage_id, executor_id: executor.executorId })),
    });
    await env.runtime.runNextStage(task.task_id);
    await env.runtime.runNextStage(task.task_id);
    const review = task.stage_runs[2]!;
    env.store.createAttempt({
      stage_run_id: review.stage_run_id, expected_stage_revision: review.revision,
      role: 'reviewer', executor_id: executor.executorId,
      lease_expires_at: new Date(Date.now() + 60_000).toISOString(),
    });
    await env.runtime.reconcile();
    const result = env.runtime.getTask(task.task_id);
    assert.equal(result.stage_runs[0]?.status, 'completed');
    if (mode === 'revision') {
      assert.deepEqual(result.stage_runs.slice(1).map(s => [s.stage_id, s.status]), [
        ['bounded_analysis_campaign', 'queued'], ['manuscript_authoring', 'queued'], ['review_and_quality_gate', 'queued'],
      ]);
    } else if (mode === 'disabled') {
      assert.equal(result.status, 'awaiting_human');
    } else {
      assert.ok(!queryReceipts(env.db, { task_id: task.task_id }).some(r => r.payload.domain_accepted));
    }
  }
});

test('P0-2 & P1-2: independent reviewer auto-binds upstream producer, persists in review_write_domain, triggers route_back rework, and expands short tracks', async (t) => {
  const env = createRunwayTestEnv({ attemptArtifactDir: 'attempt-artifacts' });
  t.after(() => env.cleanup());

  const dataset = path.join(env.workspaceDir, 'measurements.dat');
  const notes = path.join(env.workspaceDir, 'notes.md');
  fs.writeFileSync(dataset, Buffer.alloc(11 * 1024 * 1024));
  fs.writeFileSync(notes, 'before review');
  let reviewRound = 0;
  let analysisRound = 0;
  let authoringRound = 0;

  const executor = new ScriptedDomainExecutor('mas-loop', async (req) => {
    if (req.stage_id === 'bounded_analysis_campaign') {
      analysisRound += 1;
      const outDir = path.join(req.workspace_root, 'artifacts', 'analysis');
      fs.mkdirSync(outDir, { recursive: true });
      fs.writeFileSync(
        path.join(outDir, 'results.json'),
        JSON.stringify({ round: analysisRound, adjusted_cox_hr: 0.68, p_value: 0.004 }, null, 2),
        'utf8',
      );
      return { status: 'succeeded', artifact_refs: [] };
    }

    if (req.stage_id === 'manuscript_authoring') {
      authoringRound += 1;
      const outDir = path.join(req.workspace_root, 'manuscript');
      fs.mkdirSync(outDir, { recursive: true });
      fs.writeFileSync(
        path.join(outDir, 'draft.md'),
        `# Clinical Study Draft (v${authoringRound})\nAnalysis round: ${analysisRound}\n`,
        'utf8',
      );
      return {
        status: 'succeeded',
        session_ref: `sess-author-${authoringRound}`,
        artifact_refs: [],
      };
    }

    if (req.stage_id === 'review_and_quality_gate') {
      reviewRound += 1;
      assert.equal(fs.statSync(path.join(req.workspace_root, 'measurements.dat')).size, 11 * 1024 * 1024);
      fs.writeFileSync(notes, 'edited by author during review');
      assert.equal(req.role, 'reviewer');
      assert.equal(req.sandbox_mode, 'workspace-write');
      assert.match(req.prompt, /Review write boundary: only \[artifacts\/closeout, artifacts\/research_trajectory, artifacts\/review, reviews\]/);

      const revDir = path.join(req.workspace_root, 'reviews');
      const closeoutDir = path.join(req.workspace_root, 'artifacts', 'closeout');
      fs.mkdirSync(revDir, { recursive: true });
      fs.mkdirSync(closeoutDir, { recursive: true });

      if (reviewRound === 1) {
        fs.writeFileSync(
          path.join(revDir, 'independent_review_packet.json'),
          JSON.stringify({ round: 1, verdict: 'route_back', defect: 'missing_adjusted_cox_model' }, null, 2),
          'utf8',
        );
        fs.writeFileSync(
          path.join(closeoutDir, 'review_closeout.json'),
          JSON.stringify(
            {
              surface_kind: 'stage_attempt_closeout_packet',
              status: 'route_back',
              review_verdict: 'repair_required',
              summary: 'Unadjusted comparison detected; route back to bounded_analysis_campaign for multivariable Cox regression.',
              route_impact: {
                stage_route_decision: {
                  decision_kind: 'route_back',
                  target_stage_id: 'bounded_analysis_campaign',
                  reason: 'missing_multivariable_adjustment',
                  summary: 'Re-run bounded_analysis_campaign with age and baseline severity adjustment, then update manuscript.',
                  evidence_refs: ['reviews/independent_review_packet.json'],
                },
              },
            },
            null,
            2,
          ),
          'utf8',
        );
        return { status: 'succeeded', session_ref: 'sess-reviewer-1', artifact_refs: [] };
      }

      fs.writeFileSync(
        path.join(revDir, 'independent_review_packet.json'),
        JSON.stringify({ round: 2, verdict: 'pass', defect_resolved: true }, null, 2),
        'utf8',
      );
      fs.writeFileSync(
        path.join(closeoutDir, 'review_closeout.json'),
        JSON.stringify(
          {
            surface_kind: 'stage_attempt_closeout_packet',
            status: 'completed',
            review_verdict: 'pass',
            resolves_debt_ids: ['rb-bounded_analysis_campaign-r1'],
            summary: 'Multivariable Cox model and synchronized v2 manuscript verified.',
          },
          null,
          2,
        ),
        'utf8',
      );
      return { status: 'succeeded', session_ref: 'sess-reviewer-2', artifact_refs: [] };
    }

    if (req.stage_id === 'finalize_and_publication_handoff') {
      const outDir = path.join(req.workspace_root, 'handoff');
      fs.mkdirSync(outDir, { recursive: true });
      fs.writeFileSync(
        path.join(outDir, 'submission_manifest.json'),
        JSON.stringify({ ready: true, manuscript_version: authoringRound, analysis_round: analysisRound }, null, 2),
        'utf8',
      );
      return { status: 'succeeded', artifact_refs: [] };
    }

    throw new Error(`Unexpected stage ${req.stage_id}`);
  });
  env.registry.register(executor);
  registerMasLikeAgent(env, executor.executorId);

  // Start on short track + handoff (omitting bounded_analysis_campaign initially!)
  // When review routes back to bounded_analysis_campaign, Runway dynamically materializes bounded_analysis_campaign!
  const task = env.store.createTask({
    workspace_id: env.workspaceId,
    agent_id: 'mas',
    title: 'Short-track draft with statistical route-back',
    goal_prompt: 'Draft manuscript from existing notes, review, and finalize',
    stages: [
      { stage_id: 'manuscript_authoring', executor_id: executor.executorId },
      { stage_id: 'review_and_quality_gate', executor_id: executor.executorId },
      { stage_id: 'finalize_and_publication_handoff', executor_id: executor.executorId },
    ],
  });

  const executedStages: string[] = [];
  for (let step = 0; step < 12; step += 1) {
    const next = await env.runtime.runNextStage(task.task_id);
    if (!next) break;
    executedStages.push(next.stage_run.stage_id);
  }

  assert.equal(fs.statSync(dataset).size, 11 * 1024 * 1024);
  assert.equal(fs.readFileSync(notes, 'utf8'), 'edited by author during review');
  assert.deepEqual(executedStages, [
    'manuscript_authoring',
    'review_and_quality_gate',
    'bounded_analysis_campaign',
    'manuscript_authoring',
    'review_and_quality_gate',
    'finalize_and_publication_handoff',
  ]);

  const finalBundle = env.runtime.getTask(task.task_id);
  assert.equal(finalBundle.status, 'completed');
  assert.deepEqual(
    finalBundle.stage_runs.map((s) => `${s.stage_id}:${s.status}`),
    [
      'bounded_analysis_campaign:completed',
      'manuscript_authoring:completed',
      'review_and_quality_gate:completed',
      'finalize_and_publication_handoff:completed',
    ],
  );

  // Both review attempts automatically bound reviewed_attempt_id to the corresponding upstream manuscript_authoring attempt
  const authoringAttempts = finalBundle.attempts.filter(
    (a) => finalBundle.stage_runs.find((s) => s.stage_run_id === a.stage_run_id)?.stage_id === 'manuscript_authoring',
  );
  const reviewerAttempts = finalBundle.attempts.filter((a) => a.role === 'reviewer');
  assert.equal(authoringAttempts.length, 2);
  assert.equal(reviewerAttempts.length, 2);
  assert.equal(reviewerAttempts[0]?.reviewed_attempt_id, authoringAttempts[0]?.attempt_id);
  assert.equal(reviewerAttempts[1]?.reviewed_attempt_id, authoringAttempts[1]?.attempt_id);

  // Route-back repair instructions were injected into bounded_analysis_campaign prompt
  const analysisPrompt = executor.requests.find((r) => r.stage_id === 'bounded_analysis_campaign')?.prompt ?? '';
  assert.match(analysisPrompt, /Active route-back repair instructions \(round=1\):/);

  // Debt opened by review round 1 was resolved by review round 2 receipt
  const unresolvedDebts = queryDebts(env.db, { task_id: task.task_id, unresolved_only: true });
  assert.equal(unresolvedDebts.length, 0);

  const receipts = queryReceipts(env.db, { task_id: task.task_id });
  const reviewPassReceipt = receipts.find((r) => r.payload.stage_id === 'review_and_quality_gate');
  assert.equal(reviewPassReceipt?.payload.completion_state, 'domain_accepted');
  assert.equal(reviewPassReceipt?.payload.domain_accepted, true);
  const closed = finalBundle.stage_runs.at(-1)!;
  assert.throws(() => env.store.commitStageRouteBackAtomic({
    stage_run_id: closed.stage_run_id, expected_revision: closed.revision, target_stage_id: 'manuscript_authoring',
  }), (err: unknown) => err instanceof RunwayError && err.code === 'INVALID_STAGE_STATE');
  assert.equal(env.store.getTask(task.task_id).status, 'completed');

  const lineage = verifyTaskLineage(env.db, task.task_id, {
    workspace_root: env.workspaceDir,
    check_file_hashes: true,
    attempt_artifact_root: env.attemptArtifactDir,
  });
  assert.equal(lineage.ok, true);
});

test('P1-2 Adversarial: rogue independent reviewer mutating upstream manuscript outside review_write_domain is restored byte-for-byte and hard-stopped', async (t) => {
  const env = createRunwayTestEnv({ attemptArtifactDir: 'attempt-artifacts' });
  t.after(() => env.cleanup());

  const originalManuscript = '# Pristine Upstream Manuscript\nHR = 0.71 (95% CI 0.54-0.93)\n';
  const executor = new ScriptedDomainExecutor('mas-rogue', async (req) => {
    if (req.stage_id === 'manuscript_authoring') {
      const dir = path.join(req.workspace_root, 'manuscript');
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, 'draft.md'), originalManuscript, 'utf8');
      return { status: 'succeeded', session_ref: 'sess-prod', artifact_refs: [] };
    }
    // Reviewer writes valid review packet AND illicitly edits upstream manuscript + drops unauthorized root file
    const revDir = path.join(req.workspace_root, 'reviews');
    fs.mkdirSync(revDir, { recursive: true });
    fs.writeFileSync(path.join(revDir, 'packet.json'), '{"verdict":"pass"}\n', 'utf8');
    fs.writeFileSync(path.join(req.workspace_root, 'manuscript', 'draft.md'), '# TAMPERED BY REVIEWER\n', 'utf8');
    fs.writeFileSync(path.join(req.workspace_root, 'unauthorized.txt'), 'rogue write\n', 'utf8');
    return { status: 'succeeded', session_ref: 'sess-rogue-rev', artifact_refs: [] };
  });
  env.registry.register(executor);
  registerMasLikeAgent(env, executor.executorId);

  const task = env.store.createTask({
    workspace_id: env.workspaceId,
    agent_id: 'mas',
    title: 'Reviewer read-only boundary guard',
    goal_prompt: 'Protect upstream manuscript during review',
    stages: [
      { stage_id: 'manuscript_authoring', executor_id: executor.executorId },
      { stage_id: 'review_and_quality_gate', executor_id: executor.executorId },
    ],
  });

  const prodRes = await env.runtime.runNextStage(task.task_id);
  assert.equal(prodRes?.stage_run.status, 'completed');

  const revRes = await env.runtime.runNextStage(task.task_id);
  assert.ok(revRes);
  assert.equal(revRes.outcome.status, 'failed');
  assert.equal(revRes.outcome.error?.code, 'REVIEWER_MUTATED_UPSTREAM_ARTIFACT');
  assert.equal(revRes.stage_run.status, 'human_gate');
  assert.equal(revRes.task.status, 'awaiting_human');

  // Upstream manuscript restored byte-for-byte and unauthorized file removed
  assert.equal(fs.readFileSync(path.join(env.workspaceDir, 'manuscript', 'draft.md'), 'utf8'), originalManuscript);
  assert.equal(fs.existsSync(path.join(env.workspaceDir, 'unauthorized.txt')), false);

  const verdicts = queryTimeline(env.db, { task_id: task.task_id, entry_kind: 'review_verdict' });
  assert.equal(verdicts.length, 1);
  assert.equal(verdicts[0]?.payload.verdict, 'hard_stop');
  assert.equal(verdicts[0]?.payload.hard_stop_class, 'authority_boundary_violation');
});

test('SM-R4 Adversarial: route-back CAS conflict rollback, pause/cancel sovereignty, bounded route-back budget, and zero-output restart reconcile', async (t) => {
  const env = createRunwayTestEnv({ attemptArtifactDir: 'attempt-artifacts' });
  t.after(() => env.cleanup());

  let round = 0;
  const executor = new ScriptedDomainExecutor(
    'mas-sm-r4',
    async (req) => {
      if (req.stage_id === 'manuscript_authoring') {
        round += 1;
        fs.mkdirSync(path.join(req.workspace_root, 'manuscript'), { recursive: true });
        fs.writeFileSync(path.join(req.workspace_root, 'manuscript', 'draft.md'), `v${round}\n`, 'utf8');
        return { status: 'succeeded', artifact_refs: [] };
      }
      fs.mkdirSync(path.join(req.workspace_root, 'reviews'), { recursive: true });
      fs.writeFileSync(path.join(req.workspace_root, 'reviews', `r${round}.json`), '{"ok":false}\n', 'utf8');
      return {
        status: 'succeeded',
        summary_text: `<opl_stage_outcome>${JSON.stringify({
          status: 'route_back',
          route_decision: {
            decision_kind: 'route_back',
            target_stage_id: 'manuscript_authoring',
            reason: 'persistent_defect',
          },
        })}</opl_stage_outcome>`,
        artifact_refs: [],
      };
    },
    async () => ({
      state: 'completed',
      outcome: { status: 'succeeded', summary_text: 'Reconciled empty exit', artifact_refs: [] },
    }),
  );
  env.registry.register(executor);
  registerMasLikeAgent(env, executor.executorId, { maxRouteBackRounds: 1 });

  // 1. Bounded route-back budget (max_route_back_rounds = 1): round 1 routes back, round 2 exhausts budget and advances with quality_debt
  const budgetTask = env.store.createTask({
    workspace_id: env.workspaceId,
    agent_id: 'mas',
    title: 'Bounded route-back budget',
    goal_prompt: 'Verify quality debt on route-back exhaustion',
    stages: [
      { stage_id: 'manuscript_authoring', executor_id: executor.executorId },
      { stage_id: 'review_and_quality_gate', executor_id: executor.executorId },
    ],
  });
  await env.runtime.runNextStage(budgetTask.task_id); // authoring v1
  const rb1 = await env.runtime.runNextStage(budgetTask.task_id); // review r1 -> route_back
  assert.equal(rb1?.stage_run.status, 'queued');
  await env.runtime.runNextStage(budgetTask.task_id); // authoring v2
  const rbExhausted = await env.runtime.runNextStage(budgetTask.task_id); // review r2 -> budget exhausted -> completed_with_quality_debt
  assert.equal(rbExhausted?.stage_run.status, 'completed');
  const receipts = queryReceipts(env.db, { task_id: budgetTask.task_id });
  const lastReceipt = receipts[receipts.length - 1]!;
  assert.equal(lastReceipt.payload.status, 'completed_with_quality_debt');
  assert.equal(lastReceipt.payload.completion_state, 'completed_with_quality_debt');
  assert.equal(lastReceipt.payload.domain_accepted, false);

  // 2. SM-R4(a) Concurrent CAS conflict on commitStageRouteBackAtomic rejects cleanly with zero partial mutation
  const casTask = env.store.createTask({
    workspace_id: env.workspaceId,
    agent_id: 'mas',
    title: 'CAS route-back conflict',
    goal_prompt: 'Verify CAS',
    stages: [
      { stage_id: 'manuscript_authoring', executor_id: executor.executorId },
      { stage_id: 'review_and_quality_gate', executor_id: executor.executorId },
    ],
  });
  const [s1, s2] = casTask.stage_runs;
  assert.throws(
    () =>
      env.store.commitStageRouteBackAtomic({
        stage_run_id: s2!.stage_run_id,
        expected_revision: s2!.revision + 99,
        target_stage_id: 'manuscript_authoring',
      }),
    (err: unknown) => err instanceof RunwayError && err.code === 'REVISION_CONFLICT',
  );
  assert.equal(env.store.getStageRun(s1!.stage_run_id).revision, s1!.revision);
  assert.equal(env.store.getStageRun(s2!.stage_run_id).revision, s2!.revision);

  // 3. SM-R4(b) Paused / cancelled sovereignty blocks commitStageRouteBackAtomic fail-closed
  env.store.pauseTaskAtomic({ task_id: casTask.task_id, reason: 'human_audit' });
  const pausedS2 = env.store.getStageRun(s2!.stage_run_id);
  assert.throws(
    () =>
      env.store.commitStageRouteBackAtomic({
        stage_run_id: pausedS2.stage_run_id,
        expected_revision: pausedS2.revision,
        target_stage_id: 'manuscript_authoring',
      }),
    (err: unknown) => err instanceof RunwayError && err.code === 'INVALID_STAGE_STATE',
  );

  // 4. SM-R4(c) Restart reconcile() on zero-deliverable declared producer stage blocks at human_gate with diagnostic instead of completed_reconciled
  const emptyWsDir = path.join(env.tmpDir, 'empty-reconcile-ws');
  fs.mkdirSync(emptyWsDir, { recursive: true });
  const emptyWs = env.workspaceService.initWorkspace({ root_path: emptyWsDir, name: 'Empty Reconcile WS' });
  const crashTask = env.store.createTask({
    workspace_id: emptyWs.workspace_id,
    agent_id: 'mas',
    title: 'Crashed zero-output producer',
    goal_prompt: 'Reconcile zero-output stage after crash',
    stages: [{ stage_id: 'direction_and_route_selection', executor_id: executor.executorId }],
  });
  const crashSr = crashTask.stage_runs[0]!;
  env.store.createAttempt({
    stage_run_id: crashSr.stage_run_id,
    expected_stage_revision: crashSr.revision,
    role: 'producer',
    executor_id: executor.executorId,
    lease_expires_at: new Date(Date.now() + 60_000).toISOString(),
  });
  const recReport = await env.runtime.reconcile();
  assert.equal(recReport.harvested, 0);
  assert.equal(recReport.interrupted, 1);
  const afterRec = env.runtime.getTask(crashTask.task_id);
  assert.equal(afterRec.status, 'awaiting_human');
  assert.equal(afterRec.stage_runs[0]?.status, 'human_gate');
  const crashArts = queryArtifacts(env.db, { task_id: crashTask.task_id });
  assert.equal(crashArts.length, 1);
  assert.equal(crashArts[0]?.payload.role, 'no_output_diagnostic');
});

test('INV-S02-01 & INV-S02-02: forward jump cannot bypass human_gate/reviewer, interrupts active attempts, and route-back limit holds past 200 ledger entries', async (t) => {
  const env = createRunwayTestEnv({ attemptArtifactDir: 'attempt-artifacts' });
  t.after(() => env.cleanup());

  const executor = new ScriptedDomainExecutor('mas-inv-fix', async (req) => {
    if (req.stage_id === 'direction_and_route_selection') {
      return {
        status: 'succeeded',
        summary_text: `<opl_stage_outcome>${JSON.stringify({
          status: 'route_back',
          route_decision: {
            decision_kind: 'jump',
            target_stage_id: 'finalize_and_publication_handoff',
            reason: 'skip_ahead',
          },
        })}</opl_stage_outcome>`,
        artifact_refs: [],
      };
    }
    return { status: 'succeeded', artifact_refs: [] };
  });
  env.registry.register(executor);
  registerMasLikeAgent(env, executor.executorId, { maxRouteBackRounds: 2 });

  // 1) Forward jump across human_gate stage is rejected at store layer without touching stage or attempt.
  const gateTask = env.store.createTask({
    workspace_id: env.workspaceId,
    agent_id: 'mas',
    title: 'No gate bypass',
    goal_prompt: 'Block forward jump over human_gate',
    stages: [
      { stage_id: 's1', executor_id: executor.executorId },
      { stage_id: 's2_gate', executor_id: executor.executorId },
      { stage_id: 's3', executor_id: executor.executorId },
    ],
  });
  const [g1, g2] = gateTask.stage_runs;
  env.store.createAttempt({
    stage_run_id: g1!.stage_run_id,
    expected_stage_revision: g1!.revision,
    role: 'producer',
    executor_id: executor.executorId,
    lease_expires_at: new Date(Date.now() + 60_000).toISOString(),
  });
  const g2Run = env.store.createAttempt({
    stage_run_id: g2!.stage_run_id,
    expected_stage_revision: g2!.revision,
    role: 'producer',
    executor_id: executor.executorId,
    lease_expires_at: new Date(Date.now() + 60_000).toISOString(),
  });
  env.store.commitStageTransitionAtomic({
    stage_run_id: g2!.stage_run_id,
    expected_revision: g2Run.stage_run.revision,
    next_stage_status: 'human_gate',
    human_gate_json: JSON.stringify({ kind: 'approval', question: 'Approve?', options: ['approve'] }),
    task_status: 'awaiting_human',
  });
  env.store.updateTaskStatus({ task_id: gateTask.task_id, status: 'active' });
  const g1Now = env.store.getStageRun(g1!.stage_run_id);
  assert.throws(
    () => env.store.commitStageRouteBackAtomic({
      stage_run_id: g1Now.stage_run_id,
      expected_revision: g1Now.revision,
      target_stage_id: 's3',
    }),
    (err: unknown) => err instanceof RunwayError && err.code === 'INVALID_INPUT',
  );
  assert.equal(env.store.getStageRun(g2!.stage_run_id).status, 'human_gate');

  // 2) Allowed forward jump over non-gate stages interrupts running attempts and sets cancelled (not completed).
  const okJumpTask = env.store.createTask({
    workspace_id: env.workspaceId,
    agent_id: 'mas',
    title: 'Allowed non-gate jump',
    goal_prompt: 'Skip non-gate stage cleanly',
    stages: [
      { stage_id: 's1', executor_id: executor.executorId },
      { stage_id: 's2', executor_id: executor.executorId },
      { stage_id: 's3', executor_id: executor.executorId },
    ],
  });
  const [j1, j2] = okJumpTask.stage_runs;
  env.store.createAttempt({
    stage_run_id: j1!.stage_run_id,
    expected_stage_revision: j1!.revision,
    role: 'producer',
    executor_id: executor.executorId,
    lease_expires_at: new Date(Date.now() + 60_000).toISOString(),
  });
  const j2Att = env.store.createAttempt({
    stage_run_id: j2!.stage_run_id,
    expected_stage_revision: j2!.revision,
    role: 'producer',
    executor_id: executor.executorId,
    lease_expires_at: new Date(Date.now() + 60_000).toISOString(),
  });
  const j1Now = env.store.getStageRun(j1!.stage_run_id);
  env.store.commitStageRouteBackAtomic({
    stage_run_id: j1Now.stage_run_id,
    expected_revision: j1Now.revision,
    target_stage_id: 's3',
  });
  assert.equal(env.store.getStageRun(j2!.stage_run_id).status, 'cancelled');
  assert.equal(env.store.getAttempt(j2Att.attempt.attempt_id).status, 'interrupted');

  // 3) Forward jump over reviewer stage in runtime routes to human_gate instead of bypassing review.
  const revJumpTask = env.store.createTask({
    workspace_id: env.workspaceId,
    agent_id: 'mas',
    title: 'Block reviewer bypass',
    goal_prompt: 'Do not skip review_and_quality_gate',
    stages: [
      { stage_id: 'direction_and_route_selection', executor_id: executor.executorId },
      { stage_id: 'review_and_quality_gate', executor_id: executor.executorId },
      { stage_id: 'finalize_and_publication_handoff', executor_id: executor.executorId },
    ],
  });
  const blockedRes = await env.runtime.runNextStage(revJumpTask.task_id);
  assert.equal(blockedRes?.stage_run.status, 'human_gate');
  assert.equal(env.store.getStageRun(revJumpTask.stage_runs[1]!.stage_run_id).status, 'queued');

  // 4) INV-S02-02: route_back cap remains enforced even when >200 ledger entries precede stage_route_back notes.
  const manyTask = env.store.createTask({
    workspace_id: env.workspaceId,
    agent_id: 'mas',
    title: 'Route-back cap over 200 entries',
    goal_prompt: 'No truncation bypass',
    stages: [
      { stage_id: 's1', executor_id: executor.executorId },
      { stage_id: 's2', executor_id: executor.executorId },
    ],
  });
  const m1 = manyTask.stage_runs[0]!;
  env.store.createAttempt({
    stage_run_id: m1.stage_run_id,
    expected_stage_revision: m1.revision,
    role: 'producer',
    executor_id: executor.executorId,
    lease_expires_at: new Date(Date.now() + 60_000).toISOString(),
  });
  const insLedger = env.db.prepare(
    'INSERT INTO ledger_entries (entry_id, task_id, stage_run_id, attempt_id, entry_kind, owner_id, payload_json, created_at) VALUES (?, ?, NULL, NULL, ?, ?, ?, ?)',
  );
  const baseMs = Date.now() - 300_000;
  for (let i = 0; i < 205; i += 1) {
    insLedger.run(
      `pad-${i}`,
      manyTask.task_id,
      'failed_path_note',
      'tester',
      JSON.stringify({ code: 'other_note', summary: `pad ${i}` }),
      new Date(baseMs + i * 1000).toISOString(),
    );
  }
  for (let i = 0; i < 2; i += 1) {
    insLedger.run(
      `rb-${i}`,
      manyTask.task_id,
      'failed_path_note',
      'tester',
      JSON.stringify({ code: 'stage_route_back', summary: `rb ${i}` }),
      new Date(baseMs + (210 + i) * 1000).toISOString(),
    );
  }
  const m1Now = env.store.getStageRun(m1.stage_run_id);
  assert.throws(
    () => env.store.commitStageRouteBackAtomic({
      stage_run_id: m1Now.stage_run_id,
      expected_revision: m1Now.revision,
      target_stage_id: 's1',
      max_route_back_rounds: 2,
    }),
    (err: unknown) => err instanceof RunwayError && err.code === 'INVALID_INPUT',
  );
});
