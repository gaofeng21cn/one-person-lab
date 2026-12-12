import fs from 'node:fs';
import { isRecord } from '@opl/core';
import { assertSafeRefPath } from '@opl/ledger';
import { resolveConfinedReadPath } from '@opl/workspace';
import type {
  DomainQualityDebtInput,
  DomainStageOutcomeInput,
  ExecutionOutcome,
  StageRouteDecisionInput,
} from '../executors/spi.ts';

const MAX_CLOSEOUT_ARTIFACT_BYTES = 256 * 1024;
const CLOSEOUT_SURFACE_KINDS = new Set([
  'stage_attempt_closeout_packet',
  'mas_stage_action_result',
  'opl_stage_closeout',
]);
const EXPLICIT_CLOSEOUT_STATUSES = new Set([
  'completed',
  'completed_with_quality_debt',
  'route_back',
  'typed_blocker',
  'human_gate',
  'no_output',
  'no_op_with_currentness_proof',
]);
const VALID_DECISION_KINDS = new Set(['route_back', 'jump', 'repeat', 'advance', 'complete']);
const VALID_REVIEW_VERDICTS = new Set([
  'pass',
  'approved',
  'repair_required',
  'quality_debt',
  'hard_stop',
  'rejected',
]);

export function sanitizeSafeLedgerRefs(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const out: string[] = [];
  for (const entry of raw) {
    let candidate = '';
    if (typeof entry === 'string') {
      candidate = entry.trim();
    } else if (isRecord(entry)) {
      if (typeof entry.ref === 'string') candidate = entry.ref.trim();
      else if (typeof entry.path === 'string') candidate = entry.path.trim();
      else if (typeof entry.uri === 'string') candidate = entry.uri.trim();
    }
    if (!candidate) continue;
    try {
      assertSafeRefPath(candidate);
      if (!out.includes(candidate)) out.push(candidate);
    } catch {
      // Drop unsafe or non-relative URIs from Ledger ref lists
    }
  }
  return out;
}

function pickNonEmptyString(rec: Record<string, unknown>, ...keys: string[]): string | undefined {
  for (const key of keys) {
    const val = rec[key];
    if (typeof val === 'string' && val.trim().length > 0) {
      return val.trim();
    }
  }
  return undefined;
}

function parseQualityDebts(rec: Record<string, unknown>): DomainQualityDebtInput[] {
  const debts: DomainQualityDebtInput[] = [];
  const rawList = Array.isArray(rec.quality_debts)
    ? rec.quality_debts
    : Array.isArray(rec.quality_debt)
      ? rec.quality_debt
      : isRecord(rec.quality_debt)
        ? [rec.quality_debt]
        : [];
  for (const item of rawList) {
    if (typeof item === 'string' && item.trim()) {
      debts.push({ code: 'domain_quality_debt', summary: item.trim(), blocks_submission: true });
      continue;
    }
    if (!isRecord(item)) continue;
    const code = pickNonEmptyString(item, 'code', 'issue_id', 'review', 'kind') ?? 'domain_quality_debt';
    const debtId = pickNonEmptyString(item, 'debt_id', 'id');
    const summary = pickNonEmptyString(item, 'summary', 'reason', 'message', 'status');
    const sevRaw = pickNonEmptyString(item, 'severity');
    const severity =
      sevRaw === 'low' || sevRaw === 'medium' || sevRaw === 'high' || sevRaw === 'critical'
        ? sevRaw
        : undefined;
    const blocksSubmission =
      typeof item.blocks_submission === 'boolean'
        ? item.blocks_submission
        : typeof item.blocks_submission_ready_claim === 'boolean'
          ? item.blocks_submission_ready_claim
          : typeof item.blocks_quality_export === 'boolean'
            ? item.blocks_quality_export
            : true;
    const evidenceRefs = sanitizeSafeLedgerRefs(item.evidence_refs);
    const findingRefs = sanitizeSafeLedgerRefs(item.finding_ref ? [item.finding_ref] : []);
    debts.push({
      ...(debtId ? { debt_id: debtId } : {}),
      code,
      ...(summary ? { summary } : {}),
      ...(severity ? { severity } : {}),
      blocks_submission: blocksSubmission,
      ...(evidenceRefs.length > 0 ? { evidence_refs: evidenceRefs } : {}),
      ...(findingRefs[0] ? { finding_ref: findingRefs[0] } : {}),
    });
  }

  const refList = sanitizeSafeLedgerRefs(rec.quality_debt_refs);
  if (debts.length === 0 && refList.length > 0) {
    for (const ref of refList) {
      debts.push({
        code: 'domain_quality_debt_ref',
        summary: `Open quality debt ref: ${ref}`,
        blocks_submission: true,
        evidence_refs: [ref],
      });
    }
  }
  return debts;
}

function parseRouteDecision(rec: Record<string, unknown>): StageRouteDecisionInput | undefined {
  const routeImpact = isRecord(rec.route_impact) ? rec.route_impact : null;
  const srd =
    routeImpact && isRecord(routeImpact.stage_route_decision)
      ? routeImpact.stage_route_decision
      : isRecord(rec.stage_route_decision)
        ? rec.stage_route_decision
        : isRecord(rec.route_decision)
          ? rec.route_decision
          : isRecord(rec.route_back)
            ? { decision_kind: 'route_back', ...rec.route_back }
            : null;

  if (srd) {
    const kindRaw = pickNonEmptyString(srd, 'decision_kind', 'kind', 'action') ?? 'route_back';
    if (VALID_DECISION_KINDS.has(kindRaw)) {
      const decisionKind = kindRaw as StageRouteDecisionInput['decision_kind'];
      const targetStageId = pickNonEmptyString(
        srd,
        'target_stage_id',
        'target_stage',
        'owner_stage_id',
        'next_owner_stage_id',
        'stage_id',
      );
      const reason = pickNonEmptyString(srd, 'reason', 'code');
      const summary = pickNonEmptyString(srd, 'summary', 'message', 'reason');
      const evidenceRefs = sanitizeSafeLedgerRefs(srd.evidence_refs);
      const findingRefs = sanitizeSafeLedgerRefs(srd.finding_refs);
      return {
        decision_kind: decisionKind,
        ...(targetStageId ? { target_stage_id: targetStageId } : {}),
        ...(reason ? { reason } : {}),
        ...(summary ? { summary } : {}),
        ...(evidenceRefs.length > 0 ? { evidence_refs: evidenceRefs } : {}),
        ...(findingRefs.length > 0 ? { finding_refs: findingRefs } : {}),
      };
    }
  }

  const status = pickNonEmptyString(rec, 'status', 'domain_status', 'outcome');
  if (status === 'route_back') {
    const targetStageId = pickNonEmptyString(
      rec,
      'target_stage_id',
      'route_back_target_stage_id',
      'next_owner_stage_id',
      'owner_stage_id',
    );
    const reason = pickNonEmptyString(rec, 'reason', 'code');
    const summary = pickNonEmptyString(rec, 'summary', 'message', 'reason');
    const evidenceRefs = sanitizeSafeLedgerRefs(rec.evidence_refs ?? rec.failed_path_refs ?? rec.artifact_refs);
    const findingRefs = sanitizeSafeLedgerRefs(rec.finding_refs);
    return {
      decision_kind: 'route_back',
      ...(targetStageId ? { target_stage_id: targetStageId } : {}),
      ...(reason ? { reason } : {}),
      ...(summary ? { summary } : {}),
      ...(evidenceRefs.length > 0 ? { evidence_refs: evidenceRefs } : {}),
      ...(findingRefs.length > 0 ? { finding_refs: findingRefs } : {}),
    };
  }

  return undefined;
}

function normalizeCandidateRecord(rec: Record<string, unknown>, strictDiscriminator: boolean): DomainStageOutcomeInput | null {
  const surfaceKind = pickNonEmptyString(rec, 'surface_kind');
  const isKnownSurface = Boolean(surfaceKind && CLOSEOUT_SURFACE_KINDS.has(surfaceKind));
  const routeDecision = parseRouteDecision(rec);
  const rawStatus = pickNonEmptyString(rec, 'status', 'domain_status', 'closeout_status');
  const hasExplicitCloseoutStatus = Boolean(rawStatus && EXPLICIT_CLOSEOUT_STATUSES.has(rawStatus));

  if (strictDiscriminator) {
    // Avoid mistaking arbitrary JSON output (e.g. `{ "status": "completed" }` in an unrelated tool print)
    // unless it carries a recognized closeout surface_kind, route_decision, quality_debt, blocker, or non-trivial status.
    const isNonTrivialStatus =
      rawStatus === 'route_back'
      || rawStatus === 'completed_with_quality_debt'
      || rawStatus === 'typed_blocker'
      || rawStatus === 'human_gate'
      || rawStatus === 'no_output'
      || rawStatus === 'no_op_with_currentness_proof';
    if (!isKnownSurface && !routeDecision && !isNonTrivialStatus) {
      return null;
    }
  } else if (!isKnownSurface && !routeDecision && !hasExplicitCloseoutStatus) {
    return null;
  }

  const qualityDebts = parseQualityDebts(rec);
  let status: DomainStageOutcomeInput['status'] = 'completed';
  if (
    routeDecision
    && (routeDecision.decision_kind === 'route_back'
      || routeDecision.decision_kind === 'jump'
      || routeDecision.decision_kind === 'repeat')
  ) {
    status = 'route_back';
  } else if (rawStatus && EXPLICIT_CLOSEOUT_STATUSES.has(rawStatus)) {
    status = rawStatus as DomainStageOutcomeInput['status'];
  } else if (qualityDebts.length > 0) {
    status = 'completed_with_quality_debt';
  }

  const verdictRaw = pickNonEmptyString(rec, 'review_verdict', 'verdict');
  const reviewVerdict =
    verdictRaw && VALID_REVIEW_VERDICTS.has(verdictRaw)
      ? (verdictRaw as NonNullable<DomainStageOutcomeInput['review_verdict']>)
      : undefined;
  const summary = pickNonEmptyString(rec, 'summary', 'message', 'reason');
  const resolvesDebtIds = Array.isArray(rec.resolves_debt_ids)
    ? rec.resolves_debt_ids.filter((x): x is string => typeof x === 'string' && x.trim().length > 0).map((x) => x.trim())
    : [];
  const currentnessProofRefs = sanitizeSafeLedgerRefs(
    rec.currentness_proof_refs ?? rec.existing_artifact_refs ?? rec.closeout_refs,
  );
  const blockerCode = pickNonEmptyString(rec, 'blocker_code', 'code');
  let humanGate: DomainStageOutcomeInput['human_gate'];
  if (isRecord(rec.human_gate)) {
    const q = pickNonEmptyString(rec.human_gate, 'question', 'summary', 'reason');
    if (q) {
      const opts = Array.isArray(rec.human_gate.options)
        ? rec.human_gate.options.filter((o): o is string => typeof o === 'string' && o.trim().length > 0)
        : undefined;
      const ctxRefs = sanitizeSafeLedgerRefs(rec.human_gate.context_refs);
      humanGate = {
        question: q,
        ...(opts && opts.length > 0 ? { options: opts } : {}),
        ...(ctxRefs.length > 0 ? { context_refs: ctxRefs } : {}),
      };
    }
  }

  return {
    status,
    ...(summary ? { summary } : {}),
    ...(reviewVerdict ? { review_verdict: reviewVerdict } : {}),
    ...(routeDecision ? { route_decision: routeDecision } : {}),
    ...(qualityDebts.length > 0 ? { quality_debts: qualityDebts } : {}),
    ...(resolvesDebtIds.length > 0 ? { resolves_debt_ids: resolvesDebtIds } : {}),
    ...(currentnessProofRefs.length > 0 ? { currentness_proof_refs: currentnessProofRefs } : {}),
    ...(blockerCode ? { blocker_code: blockerCode } : {}),
    ...(humanGate ? { human_gate: humanGate } : {}),
  };
}

function extractJsonObjectsFromSummary(text: string): Array<{ record: Record<string, unknown>; tagged: boolean }> {
  const results: Array<{ record: Record<string, unknown>; tagged: boolean }> = [];
  const trimmed = text.trim();
  if (!trimmed) return results;

  // 1. Explicit <opl_stage_outcome>...</opl_stage_outcome> tags
  const tagRegex = /<opl_stage_outcome>\s*([\s\S]*?)\s*<\/opl_stage_outcome>/gi;
  let tagMatch: RegExpExecArray | null;
  while ((tagMatch = tagRegex.exec(trimmed)) !== null) {
    try {
      const parsed = JSON.parse(tagMatch[1]!) as unknown;
      if (isRecord(parsed)) results.push({ record: parsed, tagged: true });
    } catch {
      // ignore malformed block
    }
  }

  // 2. Fenced ```json ... ``` blocks
  const fenceRegex = /```(?:json)?\s*([\s\S]*?)\s*```/gi;
  let fenceMatch: RegExpExecArray | null;
  while ((fenceMatch = fenceRegex.exec(trimmed)) !== null) {
    const candidate = fenceMatch[1]!.trim();
    if (!candidate.startsWith('{')) continue;
    try {
      const parsed = JSON.parse(candidate) as unknown;
      if (isRecord(parsed)) results.push({ record: parsed, tagged: false });
    } catch {
      // ignore non-json fenced block
    }
  }

  // 3. Direct top-level JSON object or last JSON line
  if (trimmed.startsWith('{') && trimmed.endsWith('}')) {
    try {
      const parsed = JSON.parse(trimmed) as unknown;
      if (isRecord(parsed)) results.push({ record: parsed, tagged: false });
    } catch {
      // Could be multiple lines; fall through to line scan
    }
  }

  const lines = trimmed.split(/\r?\n/);
  for (let i = lines.length - 1; i >= Math.max(0, lines.length - 12); i -= 1) {
    const line = lines[i]!.trim();
    if (!line.startsWith('{') || !line.endsWith('}')) continue;
    try {
      const parsed = JSON.parse(line) as unknown;
      if (isRecord(parsed)) results.push({ record: parsed, tagged: false });
    } catch {
      // ignore
    }
  }

  return results;
}

export function extractDomainStageOutcome(
  outcome: ExecutionOutcome,
  workspaceRoot: string,
  verifiedArtifacts: ReadonlyArray<{ readonly path: string; readonly sha256: string }>,
): DomainStageOutcomeInput | null {
  if (outcome.domain_outcome) {
    return outcome.domain_outcome;
  }

  // 1. Inspect verified JSON closeout artifacts produced in this attempt
  for (const art of verifiedArtifacts) {
    if (!art.path.toLowerCase().endsWith('.json')) continue;
    try {
      const resolved = resolveConfinedReadPath(workspaceRoot, art.path);
      const stat = fs.statSync(resolved.resolvedPath);
      if (!stat.isFile() || stat.size <= 0 || stat.size > MAX_CLOSEOUT_ARTIFACT_BYTES) continue;
      const parsed = JSON.parse(fs.readFileSync(resolved.resolvedPath, 'utf8')) as unknown;
      if (!isRecord(parsed)) continue;
      const surfaceKind = pickNonEmptyString(parsed, 'surface_kind');
      if (!surfaceKind || !CLOSEOUT_SURFACE_KINDS.has(surfaceKind)) continue;
      const normalized = normalizeCandidateRecord(parsed, false);
      if (normalized) return normalized;
    } catch {
      // Ignore unreadable or non-closeout JSON artifacts
    }
  }

  // 2. Inspect structured blocks in summary_text
  if (outcome.summary_text) {
    const candidates = extractJsonObjectsFromSummary(outcome.summary_text);
    for (const cand of candidates) {
      const normalized = normalizeCandidateRecord(cand.record, !cand.tagged);
      if (normalized) return normalized;
    }
  }

  return null;
}
