import fs from 'node:fs';
import { PackError } from '../errors.ts';
import { resolveSafePackagePath } from '../manifest/validate.ts';

export interface AgentStageDescriptor {
  readonly stage_id: string;
  readonly stage_kind?: string;
  readonly has_deliverable_contract?: boolean;
  readonly executor_id?: string;
  readonly model_id?: string | null;
  readonly role?: 'producer' | 'reviewer' | 'repairer';
  readonly sandbox_mode?: 'read-only' | 'workspace-write';
  readonly review_write_domain?: readonly string[];
  readonly next_stage_refs?: readonly string[];
  readonly prompt_ref?: string;
  readonly policy_ref?: string;
  readonly policy_refs?: readonly string[];
  readonly skill_refs?: readonly string[];
  readonly scholar_skill_ids?: readonly string[];
  readonly dependency_skill_ids?: readonly string[];
  readonly preflight_command?: readonly string[];
  readonly invalid_ref_fields?: readonly string[];
}

export interface AgentProgressFirstPolicy {
  readonly repairer_can_be_decisive_attempt?: boolean;
  readonly codex_may_advance_skip_repeat_reverse_or_route_back?: boolean;
  readonly quality_budget_exhaustion_status?: string;
  readonly max_route_back_rounds?: number;
}

export type AgentExecutionTracks = Readonly<Record<string, readonly string[]>>;

export type AgentStageReadFailure =
  | 'agent_stages_ref_missing'
  | 'agent_stages_path_unsafe'
  | 'agent_stages_unreadable'
  | 'agent_stages_malformed'
  | 'agent_stages_empty';

export type AgentStageReadResult =
  | {
      readonly ok: true;
      readonly stages: readonly AgentStageDescriptor[];
      readonly execution_tracks?: AgentExecutionTracks;
      readonly progress_first_policy?: AgentProgressFirstPolicy;
    }
  | { readonly ok: false; readonly reason: AgentStageReadFailure };

export interface SelectAgentTrackInput {
  readonly agentId?: string | null;
  readonly stages: readonly AgentStageDescriptor[];
  readonly executionTracks?: AgentExecutionTracks;
  readonly requestedTrack?: string | null;
  readonly title?: string | null;
  readonly goalPrompt?: string | null;
}

export interface SelectedAgentTrackResult {
  readonly track_id: string | null;
  readonly selection_source: 'explicit_track' | 'intent_matched' | 'default_full';
  readonly stages: readonly AgentStageDescriptor[];
}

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

function readSafeRelDirList(value: unknown): readonly string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const out: string[] = [];
  for (const item of value) {
    if (typeof item !== 'string' || item.includes('\0')) continue;
    const normalized = item
      .trim()
      .replace(/\\+/g, '/')
      .replace(/^\.\/+/, '')
      .replace(/\/+$/, '');
    if (
      !normalized
      || normalized === '.'
      || normalized.startsWith('/')
      || /^[A-Za-z]:/.test(normalized)
      || normalized.split('/').some((seg) => !seg || seg === '.' || seg === '..')
    ) {
      continue;
    }
    if (!out.includes(normalized)) out.push(normalized);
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

function parseExecutionTracks(
  rawTracks: unknown,
  declaredStageIds: ReadonlySet<string>,
): AgentExecutionTracks | undefined {
  if (!rawTracks || typeof rawTracks !== 'object' || Array.isArray(rawTracks)) return undefined;
  const tracks: Record<string, readonly string[]> = {};
  for (const [trackIdRaw, rawList] of Object.entries(rawTracks as Record<string, unknown>)) {
    const trackId = trackIdRaw.trim();
    if (!trackId || !Array.isArray(rawList) || rawList.length === 0) continue;
    const stageIds: string[] = [];
    let allValid = true;
    for (const entry of rawList) {
      if (typeof entry !== 'string' || !entry.trim()) {
        allValid = false;
        break;
      }
      const sid = entry.trim();
      if (!declaredStageIds.has(sid)) {
        allValid = false;
        break;
      }
      stageIds.push(sid);
    }
    if (allValid && stageIds.length > 0) {
      tracks[trackId] = stageIds;
    }
  }
  return Object.keys(tracks).length > 0 ? tracks : undefined;
}

function parseProgressFirstPolicy(rawPolicy: unknown): AgentProgressFirstPolicy | undefined {
  if (!rawPolicy || typeof rawPolicy !== 'object' || Array.isArray(rawPolicy)) return undefined;
  const rec = rawPolicy as Record<string, unknown>;
  const repairerDecisive = typeof rec.repairer_can_be_decisive_attempt === 'boolean'
    ? rec.repairer_can_be_decisive_attempt
    : undefined;
  const codexRouteBack = typeof rec.codex_may_advance_skip_repeat_reverse_or_route_back === 'boolean'
    ? rec.codex_may_advance_skip_repeat_reverse_or_route_back
    : undefined;
  const exhaustionStatus = typeof rec.quality_budget_exhaustion_status === 'string' && rec.quality_budget_exhaustion_status.trim()
    ? rec.quality_budget_exhaustion_status.trim()
    : undefined;
  const maxRouteBackRounds =
    typeof rec.max_route_back_rounds === 'number'
    && Number.isInteger(rec.max_route_back_rounds)
    && rec.max_route_back_rounds >= 0
      ? rec.max_route_back_rounds
      : undefined;
  if (
    repairerDecisive === undefined
    && codexRouteBack === undefined
    && exhaustionStatus === undefined
    && maxRouteBackRounds === undefined
  ) {
    return undefined;
  }
  return {
    ...(repairerDecisive !== undefined ? { repairer_can_be_decisive_attempt: repairerDecisive } : {}),
    ...(codexRouteBack !== undefined ? { codex_may_advance_skip_repeat_reverse_or_route_back: codexRouteBack } : {}),
    ...(exhaustionStatus !== undefined ? { quality_budget_exhaustion_status: exhaustionStatus } : {}),
    ...(maxRouteBackRounds !== undefined ? { max_route_back_rounds: maxRouteBackRounds } : {}),
  };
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
  const parsedObj = parsed && typeof parsed === 'object' && !Array.isArray(parsed)
    ? (parsed as Record<string, unknown>)
    : null;
  const rawStages = Array.isArray(parsed)
    ? parsed
    : parsedObj && Array.isArray(parsedObj.stages)
      ? parsedObj.stages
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
    const stageKind = typeof record.stage_kind === 'string' && record.stage_kind.trim()
      ? record.stage_kind.trim()
      : undefined;
    const rawEnsures = record.ensures ?? record.produces ?? record.expected_outputs;
    const hasDeclaredEnsures =
      (Array.isArray(rawEnsures) && rawEnsures.length > 0)
      || (Boolean(rawEnsures) && typeof rawEnsures === 'object' && !Array.isArray(rawEnsures) && Object.keys(rawEnsures as Record<string, unknown>).length > 0);
    const hasDeliverableContract =
      record.requires_deliverable === false
        ? false
        : Boolean(record.requires_deliverable === true || stageKind || hasDeclaredEnsures);
    const executorId = typeof record.executor_id === 'string'
      ? record.executor_id.trim()
      : typeof record.executor === 'string' ? record.executor.trim() : undefined;
    const modelId = typeof record.model_id === 'string'
      ? record.model_id.trim()
      : typeof record.model === 'string' ? record.model.trim() : undefined;
    const rawRole = typeof record.role === 'string' ? record.role.trim() : undefined;
    const role: AgentStageDescriptor['role'] = rawRole === 're_reviewer' ? 'reviewer'
      : rawRole === 'producer' || rawRole === 'reviewer' || rawRole === 'repairer' ? rawRole : undefined;
    const reviewWriteDomain = readSafeRelDirList(record.review_write_domain);
    // Only the host can grant unrestricted access. A review needs an explicit output scope.
    const rawSandbox = typeof record.sandbox_mode === 'string' ? record.sandbox_mode.trim() : undefined;
    const sandboxMode = rawSandbox === 'read-only'
      || (rawSandbox === 'workspace-write' && (role !== 'reviewer' || reviewWriteDomain))
      ? rawSandbox : undefined;
    const nextStageRefs = readOptionalHintList(record.next_stage_refs);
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
      ...(stageKind ? { stage_kind: stageKind } : {}),
      ...(hasDeliverableContract ? { has_deliverable_contract: true } : {}),
      ...(executorId ? { executor_id: executorId } : {}),
      ...(modelId ? { model_id: modelId } : {}),
      ...(role ? { role } : {}),
      ...(sandboxMode ? { sandbox_mode: sandboxMode } : {}),
      ...(reviewWriteDomain ? { review_write_domain: reviewWriteDomain } : {}),
      ...(nextStageRefs ? { next_stage_refs: nextStageRefs } : {}),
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
  if (stages.length === 0) {
    return { ok: false, reason: 'agent_stages_empty' };
  }
  const declaredStageIds = new Set(stages.map((s) => s.stage_id));
  const executionTracks = parsedObj ? parseExecutionTracks(parsedObj.execution_tracks, declaredStageIds) : undefined;
  const routing = parsedObj?.routing_policy as Record<string, unknown> | undefined;
  const progress = parseProgressFirstPolicy(parsedObj?.progress_first_policy);
  const progressFirstPolicy = routing?.allow_backward === false
    ? { ...progress, codex_may_advance_skip_repeat_reverse_or_route_back: false }
    : progress;
  return {
    ok: true,
    stages,
    ...(executionTracks ? { execution_tracks: executionTracks } : {}),
    ...(progressFirstPolicy ? { progress_first_policy: progressFirstPolicy } : {}),
  };
}

const FULL_CAMPAIGN_NEGATIVE_RE =
  /(?:全流程|完整流程|全套流程|从头到尾|从零开始|端到端|投稿交付|终稿打包|成片交付|正式成片|出版清样|全书规划|full[\s_-]*(?:campaign|pipeline|lifecycle|production|workflow)|end[\s_-]*to[\s_-]*end)/i;

const TRACK_INTENT_PATTERNS: ReadonlyArray<{
  readonly trackSuffixOrId: RegExp;
  readonly intentPattern: RegExp;
}> = [
  {
    // Meta Agent: express_minimal_slice (4 stages)
    trackSuffixOrId: /^express_minimal_slice$/i,
    intentPattern:
      /(?:最小智能体(?:设计)?|最小可行智能体|最小切面(?:智能体)?|(?:快速|精简)智能体(?:设计|蓝图)|minimal\s+(?:agent|slice)\s*(?:design|blueprint)?|mvp\s+agent(?:\s+design)?)/i,
  },
  {
    // Meta Agent: express_takeover (3 stages: mission-intake -> target-agent-assessment -> evaluation-design)
    trackSuffixOrId: /^express_takeover$/i,
    intentPattern:
      /(?:(?:接管|收编|纳管|迁移接入)(?:这个|该|已有|现有|本地|目标)?(?:智能体|仓库|项目|代码仓|agent|repo)|把(?:这个|现有|已有)(?:仓库|项目)(?:接管|改造为智能体)|(?:take\s*over|adopt|onboard)\s+(?:an?\s+|the\s+|this\s+|existing\s+)?(?:agent|repo|repository|project))/i,
  },
  {
    // Meta Agent: express_fix (2 stages: evidence-diagnosis -> evolution-proposal)
    trackSuffixOrId: /^express_fix$/i,
    intentPattern:
      /(?:(?:修复|修一下|修正|修补|微调|调整)(?:一个|某个|该|这个|当前)?(?:提示词|prompt|工具|动作|脚本|评测|小?\s*bug|错误|报错|回归)|(?:quick|hot|small|minor|targeted)\s*fix|fix\s+(?:a\s+|an\s+|the\s+|this\s+)?(?:prompt|tool|action|script|bug|regression))/i,
  },
  {
    // Meta Agent: express_improve (3 stages: target-agent-assessment -> evidence-diagnosis -> evolution-proposal)
    trackSuffixOrId: /^express_improve$/i,
    intentPattern:
      /(?:(?:改进|优化|升级|迭代|增强|排查|诊断|定位|演进|进化)(?:这个|该|已有|现有|当前)?(?:智能体|agent)|(?:总是|经常|老是|有时)(?:漏掉|遗漏|出错|报错|失败|不准|误判)|(?:improve|optimize|evolve|diagnose|upgrade|refine)\s+(?:an?\s+|the\s+|this\s+|existing\s+)?agent)/i,
  },
  {
    // Meta Agent: express_create (3 stages: mission-intake -> agent-blueprint-authoring -> evaluation-design)
    trackSuffixOrId: /^express_create$/i,
    intentPattern:
      /(?:(?:新建|创建|开发|做一个|写一个|生成一个|搭一个|构建)(?:[^。\n]{0,36}?)(?:智能体|agent)|帮我做(?:一个)?(?:[^。\n]{0,36}?)(?:智能体|agent)|(?:create|build|scaffold|develop|make)\s+(?:a\s+|an\s+|new\s+)?(?:[a-z0-9_-]+\s+){0,6}agent)/i,
  },
];

function mapStageIdsToDescriptors(
  stageIds: readonly string[],
  stages: readonly AgentStageDescriptor[],
): readonly AgentStageDescriptor[] {
  const byId = new Map(stages.map((s) => [s.stage_id, s] as const));
  const resolved: AgentStageDescriptor[] = [];
  for (const sid of stageIds) {
    const desc = byId.get(sid);
    if (desc) resolved.push(desc);
  }
  return resolved;
}

/**
 * Resolve the stage list for a task from an Agent's declared `execution_tracks`,
 * honoring explicit `requestedTrack` first and otherwise matching unambiguous
 * express/short-path user intents without affecting full-lifecycle defaults.
 */
export function selectAgentExecutionTrack(input: SelectAgentTrackInput): SelectedAgentTrackResult {
  const { stages, executionTracks } = input;
  if (!executionTracks || Object.keys(executionTracks).length === 0) {
    if (input.requestedTrack && input.requestedTrack.trim()) {
      throw new PackError(
        'INVALID_INPUT',
        `Agent '${input.agentId ?? 'unknown'}' does not declare execution_tracks (requested '${input.requestedTrack.trim()}').`,
        { agent_id: input.agentId ?? null, requested_track: input.requestedTrack.trim() },
      );
    }
    return { track_id: null, selection_source: 'default_full', stages };
  }

  const trackEntries = Object.entries(executionTracks);
  const requested = input.requestedTrack?.trim();
  if (requested) {
    const exact = executionTracks[requested];
    if (exact) {
      return {
        track_id: requested,
        selection_source: 'explicit_track',
        stages: mapStageIdsToDescriptors(exact, stages),
      };
    }
    const lower = requested.toLowerCase();
    const ciMatch = trackEntries.find(([k]) => k.toLowerCase() === lower);
    if (ciMatch) {
      return {
        track_id: ciMatch[0],
        selection_source: 'explicit_track',
        stages: mapStageIdsToDescriptors(ciMatch[1], stages),
      };
    }
    if (lower === 'express' || lower === 'short' || lower === 'quick' || lower === 'fast') {
      const expressCandidates = trackEntries.filter(([k]) => k.toLowerCase().startsWith('express'));
      if (expressCandidates.length === 1) {
        return {
          track_id: expressCandidates[0]![0],
          selection_source: 'explicit_track',
          stages: mapStageIdsToDescriptors(expressCandidates[0]![1], stages),
        };
      }
    }
    if (lower === 'full' || lower === 'default') {
      const fullCandidates = trackEntries.filter(([k]) => k.toLowerCase().startsWith('full'));
      if (fullCandidates.length === 1) {
        return {
          track_id: fullCandidates[0]![0],
          selection_source: 'explicit_track',
          stages: mapStageIdsToDescriptors(fullCandidates[0]![1], stages),
        };
      }
      return { track_id: null, selection_source: 'explicit_track', stages };
    }
    throw new PackError(
      'INVALID_INPUT',
      `Unknown execution_track '${requested}' for agent '${input.agentId ?? 'unknown'}'. Available tracks: ${trackEntries.map(([k]) => k).join(', ')}.`,
      {
        agent_id: input.agentId ?? null,
        requested_track: requested,
        available_tracks: trackEntries.map(([k]) => k),
      },
    );
  }

  const combinedIntent = `${input.title ?? ''}\n${input.goalPrompt ?? ''}`.trim();
  if (combinedIntent.length > 0 && !FULL_CAMPAIGN_NEGATIVE_RE.test(combinedIntent)) {
    // 1. Direct mention of an exact declared track ID in title or goal prompt
    for (const [trackId, trackStages] of trackEntries) {
      if (combinedIntent.toLowerCase().includes(trackId.toLowerCase())) {
        return {
          track_id: trackId,
          selection_source: 'intent_matched',
          stages: mapStageIdsToDescriptors(trackStages, stages),
        };
      }
    }

    // 2. Domain-specific short-path intent matching (evaluated in rule specificity priority order)
    for (const rule of TRACK_INTENT_PATTERNS) {
      if (!rule.intentPattern.test(combinedIntent)) continue;
      const matched = trackEntries.find(([trackId]) => rule.trackSuffixOrId.test(trackId));
      if (matched) {
        return {
          track_id: matched[0],
          selection_source: 'intent_matched',
          stages: mapStageIdsToDescriptors(matched[1], stages),
        };
      }
    }

    // 3. Generic unambiguous short-track marker for any custom agent declaring a single express_* track
    const expressTracks = trackEntries.filter(([k]) => k.toLowerCase().startsWith('express'));
    if (
      expressTracks.length === 1
      && /(?:快捷路径|短路径|精简模式|快捷模式|\bexpress\s+track\b|\bshort\s+track\b|\bfast\s+track\b)/i.test(combinedIntent)
    ) {
      return {
        track_id: expressTracks[0]![0],
        selection_source: 'intent_matched',
        stages: mapStageIdsToDescriptors(expressTracks[0]![1], stages),
      };
    }
  }

  const defaultFull = trackEntries.find(
    ([k, list]) => k.toLowerCase().startsWith('full') && list.length === stages.length,
  );
  return {
    track_id: defaultFull ? defaultFull[0] : null,
    selection_source: 'default_full',
    stages: defaultFull ? mapStageIdsToDescriptors(defaultFull[1], stages) : stages,
  };
}
