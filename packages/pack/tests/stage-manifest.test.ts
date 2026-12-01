import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { readAgentStageManifest } from '../src/index.ts';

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
