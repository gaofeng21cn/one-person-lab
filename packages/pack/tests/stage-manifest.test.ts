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
