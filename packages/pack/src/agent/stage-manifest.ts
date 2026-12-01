import fs from 'node:fs';
import path from 'node:path';

/**
 * Agent stage descriptors projected from an installed standard Agent package.
 *
 * The descriptor keeps the routing bindings the runway consumes
 * (`executor_id`/`model_id`/`role`) together with the Stage instruction refs
 * that the Framework prompt assembly consumes (`prompt_ref`,
 * `policy_ref`/`policy_refs`). The refs are package-relative and stay
 * unresolved here: callers resolve them inside the installed package root so no
 * consumer has to re-parse the manifest.
 *
 * Professional Skill and knowledge refs are intentionally not read here. Skill
 * delivery belongs to the Skill carrier (see the linked contribution Issue and
 * #543), and knowledge must go through the durable catalog and an immutable
 * StageRun snapshot rather than direct file embedding.
 */
export interface AgentStageDescriptor {
  readonly stage_id: string;
  readonly executor_id?: string;
  readonly model_id?: string | null;
  readonly role?: 'producer' | 'reviewer' | 'repairer';
  readonly prompt_ref?: string;
  readonly policy_ref?: string;
  readonly policy_refs?: readonly string[];
  /**
   * Declared prompt/policy ref fields whose JSON value is not a usable
   * non-empty string (or array of such strings). Prompt assembly treats these
   * as fatal because the declared Stage instructions cannot be honoured.
   */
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

function isWithinDirectory(root: string, candidate: string) {
  return candidate === root || candidate.startsWith(`${root}${path.sep}`);
}

function readStringRef(value: unknown): { ok: true; value?: string } | { ok: false } {
  if (value === undefined || value === null) return { ok: true };
  if (typeof value !== 'string') return { ok: false };
  const trimmed = value.trim();
  return trimmed ? { ok: true, value: trimmed } : { ok: false };
}

function readStringRefList(value: unknown): { ok: true; value?: readonly string[] } | { ok: false } {
  if (value === undefined || value === null) return { ok: true };
  if (!Array.isArray(value)) return { ok: false };
  const list: string[] = [];
  for (const item of value) {
    if (typeof item !== 'string' || !item.trim()) return { ok: false };
    const trimmed = item.trim();
    if (!list.includes(trimmed)) list.push(trimmed);
  }
  return { ok: true, value: list.length ? list : undefined };
}

/**
 * Read the declared stage manifest of an installed Agent package.
 *
 * This is the readback used by the live runway: an Agent only counts as
 * stage-ready when its `stages_ref` resolves inside the installed package,
 * parses, and declares at least one stage. The projection never invents stages
 * that the package does not own.
 */
export function readAgentStageManifest(
  installPath: string,
  stagesRef: string | null | undefined,
): AgentStageReadResult {
  if (typeof stagesRef !== 'string' || !stagesRef.trim()) {
    return { ok: false, reason: 'agent_stages_ref_missing' };
  }
  let realRoot: string;
  try {
    realRoot = fs.realpathSync(installPath);
  } catch {
    return { ok: false, reason: 'agent_stages_unreadable' };
  }
  const candidate = path.resolve(realRoot, stagesRef);
  if (!isWithinDirectory(realRoot, candidate)) {
    return { ok: false, reason: 'agent_stages_path_unsafe' };
  }
  let realStages: string;
  try {
    realStages = fs.realpathSync(candidate);
  } catch {
    return { ok: false, reason: 'agent_stages_unreadable' };
  }
  // A symlink must not lift the stage manifest outside the installed package.
  if (!isWithinDirectory(realRoot, realStages)) {
    return { ok: false, reason: 'agent_stages_path_unsafe' };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(fs.readFileSync(realStages, 'utf8'));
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
    } else if (item && typeof item === 'object') {
      const rec = item as Record<string, unknown>;
      const stageId = typeof rec.stage_id === 'string'
        ? rec.stage_id.trim()
        : typeof rec.id === 'string'
          ? rec.id.trim()
          : '';
      if (!stageId) continue;
      const executorId = typeof rec.executor_id === 'string'
        ? rec.executor_id.trim()
        : typeof rec.executor === 'string'
          ? rec.executor.trim()
          : undefined;
      const modelId = typeof rec.model_id === 'string'
        ? rec.model_id.trim()
        : typeof rec.model === 'string'
          ? rec.model.trim()
          : undefined;
      const rawRole = typeof rec.role === 'string' ? rec.role.trim() : undefined;
      const role: AgentStageDescriptor['role'] =
        rawRole === 'producer' || rawRole === 'reviewer' || rawRole === 'repairer'
          ? rawRole
          : rawRole === 're_reviewer'
            ? 'reviewer'
            : undefined;

      const invalidRefFields: string[] = [];
      const prompt = readStringRef(rec.prompt_ref);
      const policy = readStringRef(rec.policy_ref);
      const policies = readStringRefList(rec.policy_refs);
      for (const [field, result] of [
        ['prompt_ref', prompt],
        ['policy_ref', policy],
        ['policy_refs', policies],
      ] as const) {
        if (!result.ok) invalidRefFields.push(field);
      }

      stages.push({
        stage_id: stageId,
        ...(executorId ? { executor_id: executorId } : {}),
        ...(modelId ? { model_id: modelId } : {}),
        ...(role ? { role } : {}),
        ...(prompt.ok && prompt.value ? { prompt_ref: prompt.value } : {}),
        ...(policy.ok && policy.value ? { policy_ref: policy.value } : {}),
        ...(policies.ok && policies.value ? { policy_refs: policies.value } : {}),
        ...(invalidRefFields.length ? { invalid_ref_fields: invalidRefFields } : {}),
      });
    }
  }
  if (!stages.length) return { ok: false, reason: 'agent_stages_empty' };
  return { ok: true, stages };
}
