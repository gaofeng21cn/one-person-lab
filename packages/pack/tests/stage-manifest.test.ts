import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { readAgentStageManifest, selectAgentExecutionTrack } from '../src/index.ts';

test('shared stage parser preserves routing and instruction refs', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'opl-stage-parser-'));
  try {
    fs.mkdirSync(path.join(root, 'agent', 'stages'), { recursive: true });
    fs.writeFileSync(path.join(root, 'agent', 'stages', 'manifest.json'), JSON.stringify({ stages: [
      { stage_id: 'a', executor_id: 'codex', prompt_ref: 'agent/prompts/a.md', policy_refs: ['agent/policies/a.md'] },
      { stage_id: 'b', prompt_ref: ['invalid'] },
    ] }));
    const result = readAgentStageManifest(root, 'agent/stages/manifest.json');
    assert.equal(result.ok, true);
    if (!result.ok) return;
    assert.deepEqual(result.stages[0], {
      stage_id: 'a', executor_id: 'codex', prompt_ref: 'agent/prompts/a.md', policy_refs: ['agent/policies/a.md'],
    });
    assert.deepEqual(result.stages[1]?.invalid_ref_fields, ['prompt_ref']);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('shared stage parser rejects unsafe manifest refs', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'opl-stage-parser-'));
  try {
    assert.deepEqual(readAgentStageManifest(root, '../manifest.json'), { ok: false, reason: 'agent_stages_path_unsafe' });
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('shared stage parser extracts optional skill_refs, scholar_skill_ids, dependency_skill_ids, role, and preflight_command non-blockingly', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'opl-stage-parser-opt-'));
  try {
    fs.mkdirSync(path.join(root, 'agent', 'stages'), { recursive: true });
    fs.writeFileSync(path.join(root, 'agent', 'stages', 'manifest.json'), JSON.stringify({
      stages: [
        {
          stage_id: 'draft',
          role: 'producer',
          skill_refs: ['agent/professional_skills/writer/SKILL.md', '', 123],
          scholar_skill_ids: ['medical-manuscript-writing'],
          dependency_skill_ids: ['mac-media-assets'],
          preflight_command: ['python3', 'scripts/preflight.py'],
        },
      ],
    }));
    const result = readAgentStageManifest(root, 'agent/stages/manifest.json');
    assert.equal(result.ok, true);
    if (!result.ok) return;
    assert.deepEqual(result.stages[0], {
      stage_id: 'draft',
      role: 'producer',
      skill_refs: ['agent/professional_skills/writer/SKILL.md'],
      scholar_skill_ids: ['medical-manuscript-writing'],
      dependency_skill_ids: ['mac-media-assets'],
      preflight_command: ['python3', 'scripts/preflight.py'],
    });
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('selectAgentExecutionTrack routes OMA create, takeover, improve, fix, minimal slice, and full lifecycle intents', () => {
  const stages = [
    { stage_id: 'mission-intake' },
    { stage_id: 'design-basis-admission' },
    { stage_id: 'target-agent-assessment' },
    { stage_id: 'stage-architecture' },
    { stage_id: 'agent-blueprint-authoring' },
    { stage_id: 'evaluation-design' },
    { stage_id: 'evidence-diagnosis' },
    { stage_id: 'evolution-proposal' },
  ];
  const executionTracks = {
    express_create: ['mission-intake', 'agent-blueprint-authoring', 'evaluation-design'],
    express_takeover: ['mission-intake', 'target-agent-assessment', 'evaluation-design'],
    express_improve: ['target-agent-assessment', 'evidence-diagnosis', 'evolution-proposal'],
    express_fix: ['evidence-diagnosis', 'evolution-proposal'],
    express_minimal_slice: ['mission-intake', 'stage-architecture', 'agent-blueprint-authoring', 'evaluation-design'],
    foundry_design: ['mission-intake', 'design-basis-admission', 'stage-architecture', 'agent-blueprint-authoring', 'evaluation-design'],
    foundry_diagnose: ['evidence-diagnosis', 'evolution-proposal'],
    full_meta_lifecycle: stages.map((s) => s.stage_id),
  };

  const createRes = selectAgentExecutionTrack({
    agentId: 'oma',
    stages,
    executionTracks,
    title: '新建智能体',
    goalPrompt: '帮我做一个管理论文资料的智能体',
  });
  assert.equal(createRes.track_id, 'express_create');
  assert.equal(createRes.selection_source, 'intent_matched');
  assert.deepEqual(createRes.stages.map((s) => s.stage_id), executionTracks.express_create);

  const takeoverRes = selectAgentExecutionTrack({
    agentId: 'oma',
    stages,
    executionTracks,
    title: '仓库接管',
    goalPrompt: '帮我接管这个仓库',
  });
  assert.equal(takeoverRes.track_id, 'express_takeover');
  assert.deepEqual(takeoverRes.stages.map((s) => s.stage_id), executionTracks.express_takeover);

  const improveRes = selectAgentExecutionTrack({
    agentId: 'oma',
    stages,
    executionTracks,
    title: '改进智能体',
    goalPrompt: '最近这个智能体总是漏掉重要信息',
  });
  assert.equal(improveRes.track_id, 'express_improve');
  assert.deepEqual(improveRes.stages.map((s) => s.stage_id), executionTracks.express_improve);

  const fixRes = selectAgentExecutionTrack({
    agentId: 'oma',
    stages,
    executionTracks,
    title: '修复提示词',
    goalPrompt: '修复一个提示词里日期解析的小 bug',
  });
  assert.equal(fixRes.track_id, 'express_fix');
  assert.deepEqual(fixRes.stages.map((s) => s.stage_id), executionTracks.express_fix);

  const minimalRes = selectAgentExecutionTrack({
    agentId: 'oma',
    stages,
    executionTracks,
    title: 'MVP',
    goalPrompt: '做一个最小可行智能体设计',
  });
  assert.equal(minimalRes.track_id, 'express_minimal_slice');
  assert.deepEqual(minimalRes.stages.map((s) => s.stage_id), executionTracks.express_minimal_slice);

  const defaultRes = selectAgentExecutionTrack({
    agentId: 'oma',
    stages,
    executionTracks,
    title: 'Engineer agent',
    goalPrompt: 'engineer-agent',
  });
  assert.equal(defaultRes.track_id, 'full_meta_lifecycle');
  assert.equal(defaultRes.selection_source, 'default_full');
  assert.equal(defaultRes.stages.length, 8);

  const fullGuardRes = selectAgentExecutionTrack({
    agentId: 'oma',
    stages,
    executionTracks,
    title: '全流程智能体开发',
    goalPrompt: '从零开始全流程创建一个复杂多阶段智能体',
  });
  assert.equal(fullGuardRes.track_id, 'full_meta_lifecycle');
  assert.equal(fullGuardRes.selection_source, 'default_full');
});

test('stage parser preserves review boundaries and routes explicitly selected package tracks', async () => {
  const { PackError, selectAgentExecutionTrack } = await import('../src/index.ts');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'opl-stage-tracks-'));
  try {
    fs.mkdirSync(path.join(root, 'agent', 'stages'), { recursive: true });
    fs.writeFileSync(path.join(root, 'agent', 'stages', 'manifest.json'), JSON.stringify({
      progress_first_policy: {
        repairer_can_be_decisive_attempt: false,
        codex_may_advance_skip_repeat_reverse_or_route_back: true,
        quality_budget_exhaustion_status: 'completed_with_quality_debt',
        max_route_back_rounds: 2,
      },
      execution_tracks: {
        express_section_draft: ['manuscript_authoring', 'review_and_quality_gate'],
        full_research_campaign: [
          'direction_and_route_selection',
          'baseline_and_evidence_setup',
          'bounded_analysis_campaign',
          'manuscript_authoring',
          'review_and_quality_gate',
          'finalize_and_publication_handoff',
        ],
        ignored_unknown_stage_track: ['manuscript_authoring', 'undeclared_stage'],
      },
      stages: [
        { stage_id: 'direction_and_route_selection', stage_kind: 'planning', role: 'producer', ensures: ['route_packet'] },
        { stage_id: 'baseline_and_evidence_setup', stage_kind: 'source_preparation', role: 'producer', ensures: ['baseline'] },
        { stage_id: 'bounded_analysis_campaign', stage_kind: 'execution', role: 'producer',
          sandbox_mode: 'danger-full-access', ensures: ['stats'] },
        { stage_id: 'manuscript_authoring', stage_kind: 'creation', role: 'producer', ensures: ['manuscript'] },
        {
          stage_id: 'review_and_quality_gate',
          stage_kind: 'review',
          role: 'reviewer',
          review_write_domain: ['reviews', './artifacts/review/', '../unsafe_ignored', 'artifacts/closeout'],
          ensures: ['review_packet'],
        },
        { stage_id: 'finalize_and_publication_handoff', stage_kind: 'packaging', role: 'reviewer',
          sandbox_mode: 'workspace-write', ensures: ['handoff'] },
      ],
    }));

    const parsed = readAgentStageManifest(root, 'agent/stages/manifest.json');
    assert.equal(parsed.ok, true);
    if (!parsed.ok) return;

    assert.deepEqual(parsed.execution_tracks, {
      express_section_draft: ['manuscript_authoring', 'review_and_quality_gate'],
      full_research_campaign: [
        'direction_and_route_selection',
        'baseline_and_evidence_setup',
        'bounded_analysis_campaign',
        'manuscript_authoring',
        'review_and_quality_gate',
        'finalize_and_publication_handoff',
      ],
    });
    assert.deepEqual(parsed.progress_first_policy, {
      repairer_can_be_decisive_attempt: false,
      codex_may_advance_skip_repeat_reverse_or_route_back: true,
      quality_budget_exhaustion_status: 'completed_with_quality_debt',
      max_route_back_rounds: 2,
    });
    const reviewStage = parsed.stages.find((s) => s.stage_id === 'review_and_quality_gate');
    assert.deepEqual(reviewStage?.review_write_domain, ['reviews', 'artifacts/review', 'artifacts/closeout']);
    assert.equal(parsed.stages[0]?.has_deliverable_contract, true);
    assert.equal(parsed.stages[2]?.sandbox_mode, undefined);
    assert.equal(parsed.stages[5]?.sandbox_mode, undefined);

    // Explicit track selection & shorthand aliases ('express', 'full')
    const explicitExpress = selectAgentExecutionTrack({
      agentId: 'mas',
      stages: parsed.stages,
      executionTracks: parsed.execution_tracks,
      requestedTrack: 'express',
    });
    assert.equal(explicitExpress.track_id, 'express_section_draft');
    assert.equal(explicitExpress.selection_source, 'explicit_track');
    assert.deepEqual(explicitExpress.stages.map((s) => s.stage_id), ['manuscript_authoring', 'review_and_quality_gate']);

    assert.throws(
      () =>
        selectAgentExecutionTrack({
          agentId: 'mas',
          stages: parsed.stages,
          executionTracks: parsed.execution_tracks,
          requestedTrack: 'non_existent_track',
        }),
      (err: unknown) => err instanceof PackError && err.code === 'INVALID_INPUT',
    );

    // Full-campaign intent stays on all 6 stages even if it mentions sections
    const fullNegative = selectAgentExecutionTrack({
      agentId: 'mas',
      stages: parsed.stages,
      executionTracks: parsed.execution_tracks,
      title: '全流程课题研究与投稿交付',
      goalPrompt: '从零开始完成统计分析、撰写各论文段落并准备投稿交付',
    });
    assert.equal(fullNegative.selection_source, 'default_full');
    assert.equal(fullNegative.stages.length, 6);

    // The caller chooses a declared track. Free text mentioning one deliverable can still request a full campaign.
    const agentMatrix: Array<{
      agentId: string;
      trackId: string;
      fullTrackId: string;
      expectedCount: number;
      fullStages: string[];
      shortStages: string[];
      prompt: string;
    }> = [
      {
        agentId: 'mas',
        trackId: 'express_section_draft',
        fullTrackId: 'full_research_campaign',
        expectedCount: 2,
        fullStages: ['direction_and_route_selection', 'baseline_and_evidence_setup', 'bounded_analysis_campaign', 'manuscript_authoring', 'review_and_quality_gate', 'finalize_and_publication_handoff'],
        shortStages: ['manuscript_authoring', 'review_and_quality_gate'],
        prompt: '撰写指定论文段落：基于已有统计结果直接起草讨论段',
      },
      {
        agentId: 'mag',
        trackId: 'express_proposal_draft',
        fullTrackId: 'full_grant_campaign',
        expectedCount: 3,
        fullStages: ['call_and_candidate_intake', 'fundability_strategy', 'specific_aims_and_structure', 'proposal_authoring', 'review_and_rebuttal', 'package_and_submit_ready'],
        shortStages: ['specific_aims_and_structure', 'proposal_authoring', 'review_and_rebuttal'],
        prompt: '快速撰写申请书：围绕立项依据与研究目标生成初稿',
      },
      {
        agentId: 'med-autocast',
        trackId: 'express_script_storyboard',
        fullTrackId: 'full_video_production',
        expectedCount: 2,
        fullStages: ['evidence-plan', 'story-directing', 'media-production', 'visual-review', 'meta-review', 'review-handoff', 'asset-curation'],
        shortStages: ['evidence-plan', 'story-directing'],
        prompt: '生成脚本和分镜：高血压清晨血压峰值科普',
      },
      {
        agentId: 'obf',
        trackId: 'express_single_chapter',
        fullTrackId: 'full_book_forge',
        expectedCount: 2,
        fullStages: ['storyline-architecture', 'chapter-production-planning', 'chapter-materialization', 'source-style-integrity-review', 'publication-proof-handoff'],
        shortStages: ['chapter-materialization', 'source-style-integrity-review'],
        prompt: '单章写作：起草第三章临床循证叙事',
      },
      {
        agentId: 'occ',
        trackId: 'express_portfolio_check',
        fullTrackId: 'full_decision_memo',
        expectedCount: 2,
        fullStages: ['mission-state', 'product-evidence', 'portfolio-macro', 'decision-design', 'execution-plan', 'record-memory'],
        shortStages: ['portfolio-macro', 'decision-design'],
        prompt: '快速组合检查：评估当前国债与权益仓位风险',
      },
      {
        agentId: 'oma',
        trackId: 'express_minimal_slice',
        fullTrackId: 'full_meta_lifecycle',
        expectedCount: 4,
        fullStages: ['mission-intake', 'design-basis-admission', 'target-agent-assessment', 'stage-architecture', 'agent-blueprint-authoring', 'evaluation-design', 'evidence-diagnosis', 'evolution-proposal'],
        shortStages: ['target-agent-assessment', 'agent-blueprint-authoring', 'evidence-diagnosis', 'evolution-proposal'],
        prompt: '最小智能体设计：快速输出智能体蓝图与演进建议',
      },
      {
        agentId: 'rca',
        trackId: 'express_deck',
        fullTrackId: 'full_visual_campaign',
        expectedCount: 3,
        fullStages: ['source_intake', 'communication_strategy', 'visual_direction', 'artifact_creation', 'review_and_revision', 'package_and_handoff'],
        shortStages: ['communication_strategy', 'artifact_creation', 'review_and_revision'],
        prompt: '快速制作幻灯片：学术组会 10 页汇报课件',
      },
      {
        agentId: 'map',
        trackId: 'express_soap_structuring',
        fullTrackId: 'full_clinical_reconcile',
        expectedCount: 2,
        fullStages: ['intake_and_deidentification', 'clinical_record_structuring', 'order_and_note_proposal', 'physician_review_and_reconcile'],
        shortStages: ['clinical_record_structuring', 'order_and_note_proposal'],
        prompt: '快速整理 SOAP 门诊记录并生成医嘱建议草案',
      },
    ];

    for (const item of agentMatrix) {
      const stages = item.fullStages.map((sid) => ({ stage_id: sid }));
      const selected = selectAgentExecutionTrack({
        agentId: item.agentId,
        stages,
        executionTracks: {
          [item.trackId]: item.shortStages,
          [item.fullTrackId]: item.fullStages,
        },
        requestedTrack: item.trackId, goalPrompt: item.prompt,
      });
      assert.equal(selected.track_id, item.trackId, `expected ${item.agentId} to select ${item.trackId}`);
      assert.equal(selected.selection_source, 'explicit_track');
      assert.equal(selected.stages.length, item.expectedCount);
      assert.deepEqual(selected.stages.map((s) => s.stage_id), item.shortStages);
    }
    const compound = selectAgentExecutionTrack({
      stages: parsed.stages, executionTracks: parsed.execution_tracks,
      goalPrompt: '先重新计算所有结果，之后撰写论文讨论，再准备整篇文稿和附件',
    });
    assert.equal(compound.stages.length, 6);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
