import fs from 'node:fs';
import path from 'node:path';
import type { AttemptRole } from '@opl/runway';

/**
 * Agent stage descriptors projected from an installed standard Agent package.
 * The shape mirrors the executor bindings the runway consumes.
 */
export interface AgentStageDescriptor {
  readonly stage_id: string;
  readonly executor_id?: string;
  readonly model_id?: string | null;
  readonly role?: AttemptRole;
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

/**
 * Read the declared stage manifest of an installed Agent package.
 *
 * This is the single readback used by both the live runway and the App
 * projection: an Agent only counts as stage-ready when its `stages_ref`
 * resolves inside the installed package, parses, and declares at least one
 * stage. The projection never invents stages that the package does not own.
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
      const role: AttemptRole | undefined =
        rawRole === 'producer' || rawRole === 'reviewer' || rawRole === 'repairer'
          ? rawRole
          : rawRole === 're_reviewer'
            ? 'reviewer'
            : undefined;
      stages.push({
        stage_id: stageId,
        ...(executorId ? { executor_id: executorId } : {}),
        ...(modelId ? { model_id: modelId } : {}),
        ...(role ? { role } : {}),
      });
    }
  }
  if (!stages.length) return { ok: false, reason: 'agent_stages_empty' };
  return { ok: true, stages };
}
