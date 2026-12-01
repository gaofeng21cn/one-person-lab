import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { readAgentStageManifest } from '../src/index.ts';

function withPackageDir<T>(fn: (pkgDir: string) => T): T {
  const pkgDir = fs.mkdtempSync(path.join(os.tmpdir(), 'opl-stage-manifest-'));
  try {
    fs.mkdirSync(path.join(pkgDir, 'agent', 'stages'), { recursive: true });
    return fn(pkgDir);
  } finally {
    fs.rmSync(pkgDir, { recursive: true, force: true });
  }
}

test('Stage manifest readback preserves declared prompt/policy refs and routing bindings', () => {
  withPackageDir((pkgDir) => {
    fs.writeFileSync(
      path.join(pkgDir, 'agent', 'stages', 'manifest.json'),
      JSON.stringify({
        stages: [{
          stage_id: 'stage-a',
          executor_id: 'codex',
          model_id: 'deepseek-flash',
          role: 'producer',
          prompt_ref: 'agent/prompts/stage-a.md',
          policy_ref: 'agent/stages/stage-a.md',
          policy_refs: ['agent/policies/extra.md'],
          skill_refs: ['agent/professional_skills/a/SKILL.md'],
          knowledge_refs: ['agent/knowledge/k1.md'],
        }],
      }),
    );

    const result = readAgentStageManifest(pkgDir, './agent/stages/manifest.json');
    assert.equal(result.ok, true);
    if (!result.ok) return;
    assert.deepEqual(result.stages, [{
      stage_id: 'stage-a',
      executor_id: 'codex',
      model_id: 'deepseek-flash',
      role: 'producer',
      prompt_ref: 'agent/prompts/stage-a.md',
      policy_ref: 'agent/stages/stage-a.md',
      policy_refs: ['agent/policies/extra.md'],
    }]);
  });
});

test('Stage manifest readback flags unusable prompt/policy refs instead of dropping them', () => {
  withPackageDir((pkgDir) => {
    fs.writeFileSync(
      path.join(pkgDir, 'agent', 'stages', 'manifest.json'),
      JSON.stringify({
        stages: [
          { stage_id: 'stage-a', prompt_ref: ['not-a-string'] },
          { stage_id: 'stage-b', policy_refs: ['agent/policies/extra.md', ''] },
          { stage_id: 'stage-c', prompt_ref: 'agent/prompts/stage-c.md' },
        ],
      }),
    );

    const result = readAgentStageManifest(pkgDir, './agent/stages/manifest.json');
    assert.equal(result.ok, true);
    if (!result.ok) return;
    const byId = new Map(result.stages.map((stage) => [stage.stage_id, stage]));
    assert.deepEqual(byId.get('stage-a')?.invalid_ref_fields, ['prompt_ref']);
    assert.equal(byId.get('stage-a')?.prompt_ref, undefined);
    assert.deepEqual(byId.get('stage-b')?.invalid_ref_fields, ['policy_refs']);
    assert.equal(byId.get('stage-c')?.invalid_ref_fields, undefined);
    assert.equal(byId.get('stage-c')?.prompt_ref, 'agent/prompts/stage-c.md');
  });
});

test('Stage manifest readback keeps rejecting unsafe or empty stage declarations', () => {
  withPackageDir((pkgDir) => {
    fs.writeFileSync(path.join(pkgDir, 'agent', 'stages', 'manifest.json'), JSON.stringify({ stages: [] }));
    assert.deepEqual(readAgentStageManifest(pkgDir, './agent/stages/manifest.json'), {
      ok: false,
      reason: 'agent_stages_empty',
    });
    assert.deepEqual(readAgentStageManifest(pkgDir, '../manifest.json'), {
      ok: false,
      reason: 'agent_stages_path_unsafe',
    });
    assert.deepEqual(readAgentStageManifest(pkgDir, ''), {
      ok: false,
      reason: 'agent_stages_ref_missing',
    });
  });
});
