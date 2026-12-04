import fs from 'node:fs';
import { PackError } from '../errors.ts';
import { resolveSafePackagePath } from '../manifest/validate.ts';

export interface AgentStageDescriptor {
  readonly stage_id: string;
  readonly executor_id?: string;
  readonly model_id?: string | null;
  readonly role?: 'producer' | 'reviewer' | 'repairer';
  readonly prompt_ref?: string;
  readonly policy_ref?: string;
  readonly policy_refs?: readonly string[];
  readonly skill_refs?: readonly string[];
  readonly scholar_skill_ids?: readonly string[];
  readonly dependency_skill_ids?: readonly string[];
  readonly preflight_command?: readonly string[];
  readonly invalid_ref_fields?: readonly string[];
}

export type AgentStageReadFailure =
  | 'agent_stages_ref_missing'
  | 'agent_stages_path_unsafe'
  | 'agent_stages_unreadable'
  | 'agent_stages_malformed'
  | 'agent_stages_empty';

export type AgentStageReadResult =
  | { readonly ok: true; readonly stages: readonly AgentStageDescriptor[] }
  | { readonly ok: false; readonly reason: AgentStageReadFailure };

function readOptionalHintList(value: unknown): readonly string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const out: string[] = [];
  for (const item of value) {
    if (typeof item !== 'string' || item.includes('\0')) continue;
    const trimmed = item.trim();
    if (trimmed && !out.includes(trimmed)) out.push(trimmed);
  }
  return out.length > 0 ? out : undefined;
}

function readStringRef(value: unknown): { readonly valid: true; readonly value?: string } | { readonly valid: false } {
  if (value === undefined || value === null) return { valid: true };
  if (typeof value !== 'string' || value.includes('\0')) return { valid: false };
  const trimmed = value.trim();
  return trimmed ? { valid: true, value: trimmed } : { valid: false };
}

function readStringRefList(value: unknown): { readonly valid: true; readonly value?: readonly string[] } | { readonly valid: false } {
  if (value === undefined || value === null) return { valid: true };
  if (!Array.isArray(value)) return { valid: false };
  const values: string[] = [];
  for (const item of value) {
    if (typeof item !== 'string' || !item.trim() || item.includes('\0')) return { valid: false };
    const trimmed = item.trim();
    if (!values.includes(trimmed)) values.push(trimmed);
  }
  return { valid: true, value: values.length ? values : undefined };
}

/** Read a Package-owned Stage manifest once for the daemon projection and Runway. */
export function readAgentStageManifest(
  installPath: string,
  stagesRef: string | null | undefined,
  options?: { readonly allowSymlinks?: boolean },
): AgentStageReadResult {
  if (typeof stagesRef !== 'string' || !stagesRef.trim()) {
    return { ok: false, reason: 'agent_stages_ref_missing' };
  }

  let manifestPath: string;
  try {
    manifestPath = resolveSafePackagePath(installPath, stagesRef.trim(), options);
  } catch (error) {
    const code = error instanceof PackError ? error.code : '';
    return {
      ok: false,
      reason: code === 'PACK_SYMLINK_ESCAPE' || code === 'INVALID_INPUT'
        ? 'agent_stages_path_unsafe'
        : 'agent_stages_unreadable',
    };
  }

  let parsed: unknown;
  try {
    const stat = fs.statSync(manifestPath);
    if (!stat.isFile()) return { ok: false, reason: 'agent_stages_malformed' };
    parsed = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  } catch {
    return { ok: false, reason: 'agent_stages_malformed' };
  }
  const rawStages = Array.isArray(parsed)
    ? parsed
    : parsed && typeof parsed === 'object' && Array.isArray((parsed as { stages?: unknown }).stages)
      ? (parsed as { stages: unknown[] }).stages
      : [];
  const stages: AgentStageDescriptor[] = [];
  for (const item of rawStages) {
    if (typeof item === 'string' && item.trim()) {
      stages.push({ stage_id: item.trim() });
      continue;
    }
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const record = item as Record<string, unknown>;
    const stageId = typeof record.stage_id === 'string'
      ? record.stage_id.trim()
      : typeof record.id === 'string' ? record.id.trim() : '';
    if (!stageId) continue;
    const executorId = typeof record.executor_id === 'string'
      ? record.executor_id.trim()
      : typeof record.executor === 'string' ? record.executor.trim() : undefined;
    const modelId = typeof record.model_id === 'string'
      ? record.model_id.trim()
      : typeof record.model === 'string' ? record.model.trim() : undefined;
    const rawRole = typeof record.role === 'string' ? record.role.trim() : undefined;
    const role: AgentStageDescriptor['role'] = rawRole === 're_reviewer' ? 'reviewer'
      : rawRole === 'producer' || rawRole === 'reviewer' || rawRole === 'repairer' ? rawRole : undefined;
    const prompt = readStringRef(record.prompt_ref);
    const policy = readStringRef(record.policy_ref);
    const policies = readStringRefList(record.policy_refs);
    const skillRefs = readOptionalHintList(record.skill_refs);
    const scholarSkillIds = readOptionalHintList(record.scholar_skill_ids);
    const dependencySkillIds = readOptionalHintList(record.dependency_skill_ids);
    const preflightCommand = readOptionalHintList(record.preflight_command);
    const invalidRefFields = [
      ...(!prompt.valid ? ['prompt_ref'] : []),
      ...(!policy.valid ? ['policy_ref'] : []),
      ...(!policies.valid ? ['policy_refs'] : []),
    ];
    const mergedPolicyRefs = [
      ...(policy.valid && policy.value ? [policy.value] : []),
      ...(policies.valid && policies.value ? policies.value : []),
    ].filter((val, idx, arr) => arr.indexOf(val) === idx);
    stages.push({
      stage_id: stageId,
      ...(executorId ? { executor_id: executorId } : {}),
      ...(modelId ? { model_id: modelId } : {}),
      ...(role ? { role } : {}),
      ...(prompt.valid && prompt.value ? { prompt_ref: prompt.value } : {}),
      ...(policy.valid && policy.value ? { policy_ref: policy.value } : {}),
      ...(mergedPolicyRefs.length ? { policy_refs: mergedPolicyRefs } : {}),
      ...(skillRefs ? { skill_refs: skillRefs } : {}),
      ...(scholarSkillIds ? { scholar_skill_ids: scholarSkillIds } : {}),
      ...(dependencySkillIds ? { dependency_skill_ids: dependencySkillIds } : {}),
      ...(preflightCommand ? { preflight_command: preflightCommand } : {}),
      ...(invalidRefFields.length ? { invalid_ref_fields: invalidRefFields } : {}),
    });
  }
  return stages.length ? { ok: true, stages } : { ok: false, reason: 'agent_stages_empty' };
}
