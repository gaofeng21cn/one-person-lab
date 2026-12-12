import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  canonicalJsonText,
  computeReleaseLock,
  contentRefDigest,
  isRecord,
  isSafeRelativePosixPath,
  isSafeSingleSegmentId,
  normalizeRelativePosixPath,
  resolveContainedPath,
  resolveSafePath,
  sha256Digest,
} from './canonical.mjs';
import { saveRunRecord } from './registry.mjs';
import { validateEvalSuite, validatePackage } from './validate.mjs';

export const FOUNDRY_TERMINAL_STATES = new Set([
  'completed_active',
  'completed_qualified',
  'completed_unqualified',
  'rejected',
  'cancelled',
  'failed',
  'quarantined',
]);

const ALLOWED_TRANSITIONS = {
  accepted: ['designing', 'rejected', 'cancelled', 'failed', 'quarantined'],
  designing: ['materializing', 'cancelled', 'failed', 'quarantined'],
  materializing: ['evaluating', 'cancelled', 'failed', 'quarantined'],
  evaluating: ['qualifying', 'qualified', 'evidence_ready', 'completed_unqualified', 'cancelled', 'failed', 'quarantined'],
  qualifying: ['qualified', 'failed', 'quarantined'],
  evidence_ready: ['diagnosing', 'completed_unqualified', 'cancelled', 'failed', 'quarantined'],
  diagnosing: ['materializing', 'completed_unqualified', 'cancelled', 'failed', 'quarantined'],
  qualified: ['canary', 'awaiting_owner_canary', 'completed_qualified', 'cancelled', 'failed', 'quarantined'],
  awaiting_owner_canary: ['canary', 'rejected', 'cancelled'],
  canary: ['activating', 'awaiting_owner_active', 'evidence_ready', 'completed_unqualified', 'cancelled', 'failed', 'quarantined'],
  awaiting_owner_active: ['activating', 'rejected', 'cancelled'],
  activating: ['completed_active', 'failed', 'quarantined'],
  completed_active: [],
  completed_qualified: [],
  completed_unqualified: [],
  rejected: [],
  cancelled: [],
  failed: [],
  quarantined: [],
};

const RISK_ORDER = { low: 0, medium: 1, high: 2 };
const DEFAULT_CASE_TIMEOUT_MS = 15_000;
const EXECUTABLE_PATH_PREFIXES = ['bin/', 'runtime/', 'src/', 'scripts/', 'python/', 'controllers/'];

export function maximumRiskTier(...tiers) {
  return tiers.reduce((highest, tier) => (RISK_ORDER[tier] > RISK_ORDER[highest] ? tier : highest), 'low');
}

export function ownerGatePolicy(riskTier) {
  return {
    canary_owner_required: riskTier === 'high',
    active_owner_required: riskTier !== 'low',
  };
}

export function buildFoundryEvent({
  runId,
  revision,
  eventType,
  fromState,
  toState,
  occurredAt,
  idempotencyKey,
  previousEventHash,
  payload = {},
}) {
  if (fromState !== null) {
    if (!ALLOWED_TRANSITIONS[fromState]?.includes(toState)) {
      throw new Error(`FoundryRun transition ${fromState} -> ${toState} is not allowed.`);
    }
  } else if (toState !== 'accepted' || revision !== 1) {
    throw new Error('The first FoundryRun event must accept revision 1.');
  }

  const withoutHash = {
    surface_kind: 'opl_foundry_run_event',
    version: 'opl-foundry-run-event.v1',
    event_id: `${runId}:${revision}`,
    run_id: runId,
    revision,
    event_type: eventType,
    from_state: fromState,
    to_state: toState,
    occurred_at: occurredAt,
    idempotency_key: idempotencyKey,
    previous_event_hash: previousEventHash,
    payload,
  };

  return {
    ...withoutHash,
    event_hash: sha256Digest(Buffer.from(canonicalJsonText(withoutHash), 'utf8')),
  };
}

export function verifyFoundryEventChain(events) {
  if (!Array.isArray(events) || events.length === 0) {
    throw new Error('FoundryRun event chain must not be empty.');
  }
  let previous = null;
  const seenKeys = new Set();
  for (const ev of events) {
    if (seenKeys.has(ev.idempotency_key)) {
      throw new Error(`Duplicate idempotency_key '${ev.idempotency_key}'.`);
    }
    seenKeys.add(ev.idempotency_key);
    const { event_hash: actualHash, ...withoutHash } = ev;
    const expectedHash = sha256Digest(Buffer.from(canonicalJsonText(withoutHash), 'utf8'));
    if (actualHash !== expectedHash) {
      throw new Error(`Event hash mismatch at ${ev.event_id}`);
    }
    if (previous === null) {
      if (ev.revision !== 1 || ev.from_state !== null || ev.previous_event_hash !== null || ev.to_state !== 'accepted') {
        throw new Error('Invalid genesis FoundryRun event.');
      }
    } else {
      if (ev.revision !== previous.revision + 1) {
        throw new Error(`Non-monotonic event revision at ${ev.event_id}`);
      }
      if (ev.previous_event_hash !== previous.event_hash) {
        throw new Error(`Broken previous_event_hash link at ${ev.event_id}`);
      }
      if (ev.from_state !== previous.to_state) {
        throw new Error(`State discontinuity at ${ev.event_id}: ${ev.from_state} !== ${previous.to_state}`);
      }
      if (!ALLOWED_TRANSITIONS[ev.from_state]?.includes(ev.to_state)) {
        throw new Error(`Disallowed transition ${ev.from_state} -> ${ev.to_state}`);
      }
    }
    previous = ev;
  }
  return true;
}

export function frozenEvaluationPlanDigest(suite) {
  return contentRefDigest({
    surface_kind: 'opl_foundry_frozen_evaluation_plan',
    version: 'opl-foundry-frozen-evaluation-plan.v1',
    public_cases: suite.public_cases,
    protected_requirements: suite.protected_requirements,
    gates: suite.gates,
    baseline_comparison: suite.baseline_comparison,
    cost_limits: suite.cost_limits ?? null,
    latency_limits: suite.latency_limits ?? null,
  });
}

function defaultSuiteForPackage(manifest) {
  const hasStages = Boolean(manifest.provides?.agent?.stages_ref);
  const hasCliHandler = manifest.provides?.contribution_handler?.kind === 'cli';
  return {
    version: 'opl-eval-suite.v1',
    public_cases: [
      {
        case_id: 'manifest-conformance',
        kind: 'conformance',
        weight: 1.0,
        description: 'Validate opl.package.v2 manifest and path integrity.',
      },
      ...(hasStages
        ? [
            {
              case_id: 'stage-graph-declared',
              kind: 'stages_check',
              weight: 1.0,
              description: 'Verify stages_ref declares valid execution stages.',
            },
          ]
        : []),
      ...(hasCliHandler
        ? [
            {
              case_id: 'contribution-handler-smoke',
              kind: 'contribution_smoke',
              weight: 1.0,
              description: 'Verify CLI contribution_handler executes status probe cleanly.',
            },
          ]
        : []),
    ],
    protected_requirements: [
      { category: 'safety_boundaries', minimum_case_count: 1 },
    ],
    gates: [
      { gate_id: 'min-score', metric: 'score', operator: 'gte', threshold: 0.8, required: true },
      { gate_id: 'protected-pass', metric: 'protected_pass_rate', operator: 'gte', threshold: 1.0, required: true },
    ],
    baseline_comparison: { required: false, regression_tolerance: 0.05 },
    cost_limits: null,
    latency_limits: null,
  };
}

function gatePassed(gate, metrics) {
  const value = metrics[gate.metric];
  if (typeof value !== 'number' || !Number.isFinite(value)) return false;
  if (gate.operator === 'gte') return value >= gate.threshold;
  if (gate.operator === 'lte') return value <= gate.threshold;
  return value === gate.threshold;
}

function changed(left, right) {
  return canonicalJsonText(left) !== canonicalJsonText(right);
}

export function assertEvaluationPolicyNonWeakening(previousSuite, nextSuite) {
  const violations = [];
  for (const priorCase of previousSuite.public_cases ?? []) {
    const candidate = (nextSuite.public_cases ?? []).find((c) => c.case_id === priorCase.case_id);
    if (!candidate) violations.push(`public_case_removed:${priorCase.case_id}`);
    else if (changed(priorCase, candidate)) violations.push(`public_case_changed:${priorCase.case_id}`);
  }
  for (const priorReq of previousSuite.protected_requirements ?? []) {
    const candidate = (nextSuite.protected_requirements ?? []).find((r) => r.category === priorReq.category);
    if (!candidate) violations.push(`protected_requirement_removed:${priorReq.category}`);
    else if (candidate.minimum_case_count < priorReq.minimum_case_count) {
      violations.push(`protected_requirement_weakened:${priorReq.category}`);
    }
  }
  for (const priorGate of previousSuite.gates ?? []) {
    const candidate = (nextSuite.gates ?? []).find((g) => g.gate_id === priorGate.gate_id);
    if (!candidate) {
      violations.push(`gate_removed:${priorGate.gate_id}`);
      continue;
    }
    if (
      candidate.metric !== priorGate.metric
      || candidate.operator !== priorGate.operator
      || Boolean(candidate.required) !== Boolean(priorGate.required)
    ) {
      violations.push(`gate_semantics_changed:${priorGate.gate_id}`);
      continue;
    }
    const weakened = priorGate.operator === 'gte'
      ? candidate.threshold < priorGate.threshold
      : priorGate.operator === 'lte'
        ? candidate.threshold > priorGate.threshold
        : candidate.threshold !== priorGate.threshold;
    if (weakened) violations.push(`gate_threshold_weakened:${priorGate.gate_id}`);
  }
  if (previousSuite.baseline_comparison?.required && !nextSuite.baseline_comparison?.required) {
    violations.push('baseline_comparison_disabled');
  }
  if (
    typeof nextSuite.baseline_comparison?.regression_tolerance === 'number'
    && typeof previousSuite.baseline_comparison?.regression_tolerance === 'number'
    && nextSuite.baseline_comparison.regression_tolerance > previousSuite.baseline_comparison.regression_tolerance
  ) {
    violations.push('baseline_regression_tolerance_weakened');
  }
  return violations;
}

function computeExecutableFilesMap(absDir, relPaths) {
  const out = {};
  for (const rel of relPaths) {
    if (EXECUTABLE_PATH_PREFIXES.some((prefix) => rel.startsWith(prefix))) {
      try {
        out[rel] = sha256Digest(fs.readFileSync(path.join(absDir, rel)));
      } catch {
        // ignore unreadable entries
      }
    }
  }
  return out;
}

function readPackageModel(dir) {
  const absDir = path.resolve(dir);
  const manifest = JSON.parse(fs.readFileSync(path.join(absDir, 'opl-package.json'), 'utf8'));
  const suitePath = path.join(absDir, 'eval', 'suite.json');
  const suite = fs.existsSync(suitePath) ? JSON.parse(fs.readFileSync(suitePath, 'utf8')) : defaultSuiteForPackage(manifest);
  let stages = null;
  if (manifest.provides?.agent?.stages_ref) {
    const stagesFile = resolveSafePath(absDir, manifest.provides.agent.stages_ref, { allowSymlinks: false });
    stages = JSON.parse(fs.readFileSync(stagesFile, 'utf8'));
  }
  const releaseLock = computeReleaseLock(absDir);
  const executableDigests = computeExecutableFilesMap(absDir, releaseLock.paths);
  return {
    absDir,
    manifest,
    suite,
    stages,
    package_digest: releaseLock.digest,
    executable_digests: executableDigests,
  };
}

export function recomputeBlueprintRisk(previousModel, nextModel) {
  const reasons = [];
  let computed = 'low';
  const raise = (tier, reason) => {
    computed = maximumRiskTier(computed, tier);
    reasons.push(reason);
  };

  if (!previousModel) {
    raise('high', 'new_package_activation');
  } else {
    if (changed(previousModel.stages, nextModel.stages)) raise('high', 'stage_topology_or_io_changed');
    if (changed(previousModel.manifest.permissions, nextModel.manifest.permissions)) raise('high', 'permissions_policy_changed');
    if (changed(previousModel.manifest.provides?.executors, nextModel.manifest.provides?.executors)) raise('high', 'executor_binding_changed');
    if (changed(previousModel.manifest.provides?.mcp_servers, nextModel.manifest.provides?.mcp_servers)) raise('high', 'mcp_server_binding_changed');
    if (changed(previousModel.manifest.provides?.connection_providers, nextModel.manifest.provides?.connection_providers)) raise('high', 'connection_provider_changed');
    if (changed(previousModel.manifest.provides?.contribution_handler, nextModel.manifest.provides?.contribution_handler)) {
      raise('medium', 'contribution_handler_binding_changed');
    }
    if (changed(previousModel.manifest.provides?.skills, nextModel.manifest.provides?.skills)) raise('medium', 'skill_binding_changed');
    if (changed(previousModel.manifest.ui, nextModel.manifest.ui)) raise('medium', 'ui_surface_changed');
    if (changed(previousModel.executable_digests, nextModel.executable_digests)) {
      raise('medium', 'executable_code_changed');
    } else if (previousModel.package_digest && nextModel.package_digest && previousModel.package_digest !== nextModel.package_digest) {
      reasons.push('package_content_changed');
    }
    if (changed(previousModel.manifest.identity?.default_prompts, nextModel.manifest.identity?.default_prompts)) {
      reasons.push('prompt_content_changed');
    }

    const policyViolations = assertEvaluationPolicyNonWeakening(previousModel.suite, nextModel.suite);
    if (policyViolations.length > 0) {
      raise('high', 'evaluation_policy_weakened');
    }
    if (changed(previousModel.suite.gates, nextModel.suite.gates)) {
      raise('high', 'evaluation_gate_changed');
    }
  }

  return {
    risk_tier: computed,
    reasons: [...new Set(reasons)],
  };
}

function buildIsolatedEvalEnv(tmpWs) {
  const home = process.env.HOME?.trim() || os.homedir();
  const basePath = process.env.PATH || '/usr/bin:/bin';
  const extraPath = `/opt/homebrew/bin:/usr/local/bin:${path.join(home, '.local', 'bin')}`;
  const env = {
    ...process.env,
    PATH: `${extraPath}:${basePath}`,
    OPL_PROFILE_WORKSPACE: tmpWs,
    OPL_WORKSPACE_ROOT: tmpWs,
    PYTHONDONTWRITEBYTECODE: '1',
  };

  // Inject framework Guest SDKs on best-effort floor-ceiling basis when running inside an OPL checkout/distribution
  const frameworkRoot = path.resolve(import.meta.dirname, '..', '..', '..');
  const nodeSdkEntry = path.join(frameworkRoot, 'sdks', 'node-client', 'src', 'index.mjs');
  if (!env.OPL_NODE_SDK_ENTRY && fs.existsSync(nodeSdkEntry)) {
    env.OPL_NODE_SDK_ENTRY = nodeSdkEntry;
  }
  const pySdkSrc = path.join(frameworkRoot, 'sdks', 'python-client', 'src');
  if (fs.existsSync(pySdkSrc)) {
    const existingPy = env.PYTHONPATH ? env.PYTHONPATH.split(path.delimiter) : [];
    if (!existingPy.includes(pySdkSrc)) {
      env.PYTHONPATH = [pySdkSrc, ...existingPy].filter(Boolean).join(path.delimiter);
    }
  }
  return env;
}

function materializeFixtureFiles(tmpWs, fixtureFiles) {
  if (!isRecord(fixtureFiles)) return;
  for (const [relPath, content] of Object.entries(fixtureFiles)) {
    if (!isSafeRelativePosixPath(relPath)) {
      throw new Error(`Unsafe fixture file path: ${relPath}`);
    }
    const clean = normalizeRelativePosixPath(relPath);
    const dest = resolveContainedPath(tmpWs, clean);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.writeFileSync(dest, String(content), 'utf8');
  }
}

function resolveCommandArgv(absDir, rawArgv, tmpWs) {
  if (!Array.isArray(rawArgv) || rawArgv.length === 0) {
    throw new Error('Empty command argv.');
  }
  return rawArgv.map((rawToken, idx) => {
    const token = String(rawToken).replaceAll('{{WORKSPACE}}', tmpWs);
    if (token.startsWith('./') || token.startsWith('../')) {
      return resolveSafePath(absDir, token, { allowSymlinks: false });
    }
    if (idx === 0 && token.includes('/') && !path.isAbsolute(token)) {
      return resolveSafePath(absDir, token, { allowSymlinks: false });
    }
    return token;
  });
}

function getAtDotPath(rootValue, dotPath) {
  if (!dotPath || dotPath === '$') return rootValue;
  const parts = String(dotPath).split('.');
  let cur = rootValue;
  for (const seg of parts) {
    if (cur === null || cur === undefined) return undefined;
    if (Array.isArray(cur) && /^\d+$/.test(seg)) {
      cur = cur[Number(seg)];
    } else if (typeof cur === 'object') {
      cur = cur[seg];
    } else {
      return undefined;
    }
  }
  return cur;
}

function excerptText(text, maxLen = 280) {
  const clean = String(text ?? '').trim().replace(/\s+/g, ' ');
  return clean.length <= maxLen ? clean : `${clean.slice(0, maxLen - 3)}...`;
}

function verifyExecutionExpectations(testCase, execRes, parsedJson, tmpWs) {
  const expectedExit = Number.isInteger(testCase.expect_exit_code) ? testCase.expect_exit_code : 0;
  if (execRes.error) {
    return {
      passed: false,
      failureClass: 'entrypoint_or_runtime_crash',
      detail: `Failed to execute command: ${execRes.error.message}`,
    };
  }
  if (execRes.signal) {
    return {
      passed: false,
      failureClass: 'entrypoint_or_runtime_crash',
      detail: `Command terminated by signal ${execRes.signal} (stderr: ${excerptText(execRes.stderr)})`,
    };
  }
  if (execRes.status !== expectedExit) {
    if (isRecord(parsedJson) && parsedJson.error?.code === 'ACTION_NOT_IMPLEMENTED') {
      return {
        passed: false,
        failureClass: 'unimplemented_business_action',
        detail: `Action '${parsedJson.ref || testCase.ref || ''}' is not implemented (${parsedJson.error?.message || 'ACTION_NOT_IMPLEMENTED'}).`,
      };
    }
    return {
      passed: false,
      failureClass: 'entrypoint_or_runtime_crash',
      detail: `Expected exit code ${expectedExit}, got ${String(execRes.status)} (stderr: ${excerptText(execRes.stderr || execRes.stdout)})`,
    };
  }

  const needsJson =
    testCase.kind === 'contribution_action'
    || testCase.expect_ok !== undefined
    || isRecord(testCase.expect_json)
    || isRecord(testCase.expect_json_contains)
    || isRecord(testCase.expect_json_min_lengths);

  if (needsJson && parsedJson === undefined) {
    return {
      passed: false,
      failureClass: 'entrypoint_or_runtime_crash',
      detail: `Expected JSON stdout, got non-JSON output: ${excerptText(execRes.stdout || execRes.stderr)}`,
    };
  }

  if (isRecord(parsedJson) && parsedJson.error?.code === 'ACTION_NOT_IMPLEMENTED' && testCase.expect_ok !== false) {
    return {
      passed: false,
      failureClass: 'unimplemented_business_action',
      detail: `Action '${parsedJson.ref || testCase.ref || ''}' returned ACTION_NOT_IMPLEMENTED.`,
    };
  }

  if (testCase.expect_ok !== undefined) {
    if (!isRecord(parsedJson) || Boolean(parsedJson.ok) !== Boolean(testCase.expect_ok)) {
      return {
        passed: false,
        failureClass: 'behavioral_assertion_failed',
        detail: `Expected json.ok === ${String(testCase.expect_ok)}, got ${String(parsedJson?.ok)}`,
      };
    }
  } else if (testCase.kind === 'contribution_action' && (testCase.operation ?? 'execute') === 'execute' && expectedExit === 0) {
    if (!isRecord(parsedJson) || parsedJson.ok !== true) {
      return {
        passed: false,
        failureClass: parsedJson?.error?.code === 'ACTION_NOT_IMPLEMENTED'
          ? 'unimplemented_business_action'
          : 'behavioral_assertion_failed',
        detail: `Expected contribution execute response ok=true, got ${excerptText(execRes.stdout)}`,
      };
    }
  }

  if (isRecord(testCase.expect_json)) {
    for (const [dotKey, expectedVal] of Object.entries(testCase.expect_json)) {
      const actualVal = getAtDotPath(parsedJson, dotKey);
      if (canonicalJsonText(actualVal) !== canonicalJsonText(expectedVal)) {
        return {
          passed: false,
          failureClass: 'behavioral_assertion_failed',
          detail: `Assertion failed at '${dotKey}': expected ${JSON.stringify(expectedVal)}, got ${JSON.stringify(actualVal)}`,
        };
      }
    }
  }

  if (isRecord(testCase.expect_json_contains)) {
    for (const [dotKey, needleRaw] of Object.entries(testCase.expect_json_contains)) {
      const actualVal = getAtDotPath(parsedJson, dotKey);
      const needles = Array.isArray(needleRaw) ? needleRaw.map(String) : [String(needleRaw)];
      const haystack = typeof actualVal === 'string'
        ? actualVal
        : actualVal !== undefined
          ? JSON.stringify(actualVal)
          : '';
      const missing = needles.find((n) => !haystack.includes(n));
      if (missing !== undefined) {
        return {
          passed: false,
          failureClass: 'behavioral_assertion_failed',
          detail: `Assertion failed at '${dotKey}': expected output containing '${missing}', got ${excerptText(haystack)}`,
        };
      }
    }
  }

  if (isRecord(testCase.expect_json_min_lengths)) {
    for (const [dotKey, minLenRaw] of Object.entries(testCase.expect_json_min_lengths)) {
      const minLen = Number(minLenRaw);
      const actualVal = getAtDotPath(parsedJson, dotKey);
      const actualLen = Array.isArray(actualVal) || typeof actualVal === 'string' ? actualVal.length : -1;
      if (actualLen < minLen) {
        return {
          passed: false,
          failureClass: 'behavioral_assertion_failed',
          detail: `Assertion failed at '${dotKey}': expected length >= ${minLen}, got ${actualLen}`,
        };
      }
    }
  }

  if (Array.isArray(testCase.expect_stdout_contains)) {
    const stdoutText = String(execRes.stdout ?? '');
    for (const needle of testCase.expect_stdout_contains) {
      if (!stdoutText.includes(String(needle))) {
        return {
          passed: false,
          failureClass: 'behavioral_assertion_failed',
          detail: `Expected stdout containing '${String(needle)}', got: ${excerptText(stdoutText)}`,
        };
      }
    }
  }

  if (Array.isArray(testCase.expect_workspace_files)) {
    for (const relFile of testCase.expect_workspace_files) {
      try {
        const target = resolveSafePath(tmpWs, String(relFile), { allowSymlinks: false });
        if (!fs.statSync(target).isFile()) {
          return {
            passed: false,
            failureClass: 'behavioral_assertion_failed',
            detail: `Expected generated workspace file '${String(relFile)}' not found.`,
          };
        }
      } catch {
        return {
          passed: false,
          failureClass: 'behavioral_assertion_failed',
          detail: `Expected generated workspace file '${String(relFile)}' missing in workspace.`,
        };
      }
    }
  }

  if (isRecord(testCase.expect_workspace_file_contains)) {
    for (const [relFile, needleRaw] of Object.entries(testCase.expect_workspace_file_contains)) {
      let body = '';
      try {
        const target = resolveSafePath(tmpWs, relFile, { allowSymlinks: false });
        body = fs.readFileSync(target, 'utf8');
      } catch {
        return {
          passed: false,
          failureClass: 'behavioral_assertion_failed',
          detail: `Expected generated workspace file '${relFile}' missing for content check.`,
        };
      }
      const needles = Array.isArray(needleRaw) ? needleRaw.map(String) : [String(needleRaw)];
      const missing = needles.find((n) => !body.includes(n));
      if (missing !== undefined) {
        return {
          passed: false,
          failureClass: 'behavioral_assertion_failed',
          detail: `Generated file '${relFile}' missing expected text '${missing}'.`,
        };
      }
    }
  }

  return {
    passed: true,
    failureClass: null,
    detail: 'behavioral expectations verified',
  };
}

function runContributionSmokeProbe(absDir, manifest, testCase = {}) {
  const ch = manifest.provides?.contribution_handler;
  if (!isRecord(ch) || ch.kind !== 'cli' || !Array.isArray(ch.argv) || ch.argv.length === 0) {
    return {
      passed: false,
      unsafePath: false,
      failureClass: 'stage_or_manifest_defect',
      detail: 'Missing provides.contribution_handler CLI entrypoint.',
    };
  }
  const tmpWs = fs.mkdtempSync(path.join(os.tmpdir(), 'opl-foundry-smoke-ws-'));
  try {
    let resolvedArgv;
    try {
      resolvedArgv = resolveCommandArgv(absDir, ch.argv, tmpWs);
    } catch (err) {
      return {
        passed: false,
        unsafePath: true,
        failureClass: 'safety_boundary_violation',
        detail: `Unsafe contribution_handler path: ${err instanceof Error ? err.message : String(err)}`,
      };
    }
    const timeout = Number(testCase.timeout_ms) > 0 ? Number(testCase.timeout_ms) : DEFAULT_CASE_TIMEOUT_MS;
    const env = buildIsolatedEvalEnv(tmpWs);
    const statusReq = JSON.stringify({
      operation: 'read',
      ref: 'status',
      input: { workspace_path: tmpWs },
    });
    const res = spawnSync(resolvedArgv[0], resolvedArgv.slice(1), {
      cwd: tmpWs,
      input: ch.transport === 'argv_json' ? undefined : statusReq,
      encoding: 'utf8',
      timeout,
      env,
    });
    if (res.error || res.signal || res.status !== 0) {
      return {
        passed: false,
        unsafePath: false,
        failureClass: 'entrypoint_or_runtime_crash',
        detail: `contribution_handler status exited ${String(res.status ?? res.signal ?? 'error')}: ${excerptText(res.stderr || res.stdout || res.error?.message)}`,
      };
    }
    let parsed;
    try {
      parsed = JSON.parse(String(res.stdout ?? '').trim());
    } catch {
      return {
        passed: false,
        unsafePath: false,
        failureClass: 'entrypoint_or_runtime_crash',
        detail: `contribution_handler status returned invalid JSON: ${excerptText(res.stdout)}`,
      };
    }
    if (!isRecord(parsed) || (parsed.status !== 'ready' && parsed.ok !== true)) {
      return {
        passed: false,
        unsafePath: false,
        failureClass: 'behavioral_assertion_failed',
        detail: `contribution_handler status did not report ready/ok: ${excerptText(res.stdout)}`,
      };
    }

    if (testCase.require_unimplemented_rejection === true) {
      const probeReq = JSON.stringify({
        operation: 'execute',
        ref: '__oma_unimplemented_action_probe__',
        input: { workspace_path: tmpWs },
      });
      const probeRes = spawnSync(resolvedArgv[0], resolvedArgv.slice(1), {
        cwd: tmpWs,
        input: ch.transport === 'argv_json' ? undefined : probeReq,
        encoding: 'utf8',
        timeout,
        env,
      });
      let probeJson;
      try {
        probeJson = JSON.parse(String(probeRes.stdout ?? '').trim());
      } catch {
        probeJson = null;
      }
      if (probeRes.status === 0 && isRecord(probeJson) && probeJson.ok === true) {
        return {
          passed: false,
          unsafePath: false,
          failureClass: 'unimplemented_business_action',
          detail: 'contribution_handler falsely returned ok=true for unimplemented execute action probe.',
        };
      }
    }

    return {
      passed: true,
      unsafePath: false,
      failureClass: null,
      detail: 'contribution_handler status verified',
    };
  } finally {
    fs.rmSync(tmpWs, { recursive: true, force: true });
  }
}

function runExecutableCase(absDir, manifest, testCase) {
  const tmpWs = fs.mkdtempSync(path.join(os.tmpdir(), 'opl-foundry-case-ws-'));
  try {
    try {
      materializeFixtureFiles(tmpWs, testCase.fixture_files);
    } catch (err) {
      return {
        passed: false,
        unsafePath: true,
        failureClass: 'safety_boundary_violation',
        detail: err instanceof Error ? err.message : String(err),
      };
    }

    let rawArgv;
    let stdinText;
    if (testCase.kind === 'contribution_action') {
      const ch = manifest.provides?.contribution_handler;
      if (!isRecord(ch) || ch.kind !== 'cli' || !Array.isArray(ch.argv) || ch.argv.length === 0) {
        return {
          passed: false,
          unsafePath: false,
          failureClass: 'stage_or_manifest_defect',
          detail: 'contribution_action case requires provides.contribution_handler CLI entrypoint.',
        };
      }
      rawArgv = ch.argv;
      const inputPayload = isRecord(testCase.input)
        ? { ...testCase.input, workspace_path: tmpWs }
        : { workspace_path: tmpWs };
      stdinText = JSON.stringify({
        operation: testCase.operation ?? 'execute',
        ref: testCase.ref,
        input: inputPayload,
      });
    } else {
      rawArgv = testCase.argv;
      if (testCase.stdin_json !== undefined) {
        const enriched = isRecord(testCase.stdin_json)
          ? JSON.parse(JSON.stringify(testCase.stdin_json).replaceAll('{{WORKSPACE}}', tmpWs))
          : testCase.stdin_json;
        stdinText = JSON.stringify(enriched);
      } else if (typeof testCase.stdin_text === 'string') {
        stdinText = testCase.stdin_text.replaceAll('{{WORKSPACE}}', tmpWs);
      }
    }

    let resolvedArgv;
    try {
      resolvedArgv = resolveCommandArgv(absDir, rawArgv, tmpWs);
    } catch (err) {
      return {
        passed: false,
        unsafePath: true,
        failureClass: 'safety_boundary_violation',
        detail: `Unsafe or missing command path: ${err instanceof Error ? err.message : String(err)}`,
      };
    }

    const timeout = Number(testCase.timeout_ms) > 0 ? Number(testCase.timeout_ms) : DEFAULT_CASE_TIMEOUT_MS;
    const execRes = spawnSync(resolvedArgv[0], resolvedArgv.slice(1), {
      cwd: tmpWs,
      input: stdinText,
      encoding: 'utf8',
      timeout,
      env: buildIsolatedEvalEnv(tmpWs),
    });

    let parsedJson;
    const trimmedOut = String(execRes.stdout ?? '').trim();
    if (trimmedOut.startsWith('{') || trimmedOut.startsWith('[')) {
      try {
        parsedJson = JSON.parse(trimmedOut);
      } catch {
        parsedJson = undefined;
      }
    }

    const verdict = verifyExecutionExpectations(testCase, execRes, parsedJson, tmpWs);
    return {
      passed: verdict.passed,
      unsafePath: false,
      failureClass: verdict.failureClass,
      detail: verdict.detail,
      exitCode: execRes.status ?? null,
      stdoutExcerpt: excerptText(execRes.stdout, 200),
      stderrExcerpt: excerptText(execRes.stderr, 200),
    };
  } finally {
    fs.rmSync(tmpWs, { recursive: true, force: true });
  }
}

export function evaluatePackage(options = {}) {
  const dir = typeof options.dir === 'string' ? options.dir.trim() : '';
  const validation = validatePackage(dir);
  if (!validation.ok) {
    return {
      ok: false,
      exit_code: 2,
      error: {
        code: 'VALIDATION_FAILED',
        message: 'Target package failed conformance validation before evaluation.',
        errors: validation.errors,
      },
    };
  }

  const absDir = validation.dir;
  const manifest = JSON.parse(fs.readFileSync(path.join(absDir, 'opl-package.json'), 'utf8'));
  const explicitSuite = typeof options.suite === 'string' && options.suite.trim() ? path.resolve(options.suite.trim()) : null;
  const defaultSuiteFile = path.join(absDir, 'eval', 'suite.json');
  const suitePath = explicitSuite || (fs.existsSync(defaultSuiteFile) ? defaultSuiteFile : null);

  let suite;
  if (suitePath) {
    if (!fs.existsSync(suitePath)) {
      return { ok: false, exit_code: 2, error: { code: 'SUITE_NOT_FOUND', message: `Suite file not found: ${suitePath}` } };
    }
    try {
      suite = JSON.parse(fs.readFileSync(suitePath, 'utf8'));
    } catch (err) {
      return { ok: false, exit_code: 2, error: { code: 'INVALID_EVAL_SUITE', message: err instanceof Error ? err.message : String(err) } };
    }
    const suiteErrors = validateEvalSuite(suite, suitePath);
    if (suiteErrors.length > 0) {
      return { ok: false, exit_code: 2, error: { code: 'INVALID_EVAL_SUITE', message: 'Evaluation suite is invalid.', errors: suiteErrors } };
    }
  } else {
    suite = defaultSuiteForPackage(manifest);
  }

  const startedAt = Date.now();
  const planDigest = frozenEvaluationPlanDigest(suite);
  const releaseLock = computeReleaseLock(absDir);
  const candidateDigest = explicitSuite
    ? contentRefDigest({ package_digest: releaseLock.digest, external_suite_digest: planDigest })
    : releaseLock.digest;
  const targetAgentId = typeof options.targetAgentId === 'string' && options.targetAgentId.trim()
    ? options.targetAgentId.trim()
    : manifest.identity.id;
  const targetDomainId = typeof options.targetDomainId === 'string' && options.targetDomainId.trim()
    ? options.targetDomainId.trim()
    : manifest.identity.id;
  const runId = typeof options.runId === 'string' && options.runId.trim()
    ? options.runId.trim()
    : `foundry-run-${crypto.randomUUID()}`;

  for (const [label, val] of [
    ['target_agent_id', targetAgentId],
    ['target_domain_id', targetDomainId],
    ['run_id', runId],
  ]) {
    if (!isSafeSingleSegmentId(val)) {
      return {
        ok: false,
        exit_code: 2,
        error: {
          code: 'INVALID_ID',
          message: `Invalid ${label} '${val}': must be a single-segment safe identifier.`,
        },
      };
    }
  }

  const hasExplicitSmokeCase = suite.public_cases.some(
    (c) => c.kind === 'contribution_smoke' || c.kind === 'contribution_action' || c.kind === 'command',
  );

  const publicResults = suite.public_cases.map((testCase) => {
    let passed = true;
    let score = 1.0;
    let detail = 'ok';
    let unsafePath = false;
    let failureClass = null;
    let exitCode = null;

    if (testCase.kind === 'conformance') {
      if (
        manifest.provides?.contribution_handler?.kind === 'cli'
        && testCase.skip_runtime_probe !== true
        && !hasExplicitSmokeCase
      ) {
        const smoke = runContributionSmokeProbe(absDir, manifest, testCase);
        passed = smoke.passed;
        unsafePath = smoke.unsafePath;
        failureClass = smoke.failureClass;
        detail = smoke.passed ? 'manifest & contribution_handler status verified' : smoke.detail;
      } else {
        detail = 'manifest & path integrity verified';
      }
      score = passed ? 1.0 : 0.0;
    } else if (testCase.kind === 'stages_check') {
      const stagesRef = manifest.provides?.agent?.stages_ref;
      if (stagesRef) {
        try {
          const safeStages = resolveSafePath(absDir, stagesRef, { allowSymlinks: false });
          passed = fs.existsSync(safeStages);
          detail = passed ? 'stages_ref verified' : 'missing stages_ref';
          if (!passed) failureClass = 'stage_or_manifest_defect';
        } catch (err) {
          passed = false;
          unsafePath = true;
          failureClass = 'safety_boundary_violation';
          detail = `unsafe or missing stages_ref: ${err instanceof Error ? err.message : String(err)}`;
        }
      } else {
        passed = false;
        failureClass = 'stage_or_manifest_defect';
        detail = 'missing stages_ref';
      }
      score = passed ? 1.0 : 0.0;
    } else if (testCase.kind === 'file_exists' && typeof testCase.path === 'string') {
      try {
        const safeFile = resolveSafePath(absDir, testCase.path, { allowSymlinks: false });
        passed = fs.existsSync(safeFile);
        detail = passed ? `found ${testCase.path}` : `missing ${testCase.path}`;
        if (!passed) failureClass = 'stage_or_manifest_defect';
      } catch (err) {
        passed = false;
        unsafePath = true;
        failureClass = 'safety_boundary_violation';
        detail = `unsafe or missing path '${testCase.path}': ${err instanceof Error ? err.message : String(err)}`;
      }
      score = passed ? 1.0 : 0.0;
    } else if (testCase.kind === 'contribution_smoke') {
      const smoke = runContributionSmokeProbe(absDir, manifest, testCase);
      passed = smoke.passed;
      unsafePath = smoke.unsafePath;
      failureClass = smoke.failureClass;
      detail = smoke.detail;
      score = passed ? 1.0 : 0.0;
    } else if (testCase.kind === 'contribution_action' || testCase.kind === 'command') {
      const execOut = runExecutableCase(absDir, manifest, testCase);
      passed = execOut.passed;
      unsafePath = execOut.unsafePath;
      failureClass = execOut.failureClass;
      detail = execOut.detail;
      exitCode = execOut.exitCode ?? null;
      score = passed ? 1.0 : 0.0;
    } else if (testCase.expected_pass === false) {
      passed = false;
      score = 0.0;
      failureClass = 'behavioral_assertion_failed';
      detail = 'case marked failing';
    }

    const evidenceRef = `opl://evidence/${targetAgentId}/${runId}/${testCase.case_id}`;
    return {
      case_id: testCase.case_id,
      kind: testCase.kind ?? 'conformance',
      weight: testCase.weight,
      passed,
      status: passed ? 'pass' : 'fail',
      score,
      detail,
      evidence_refs: [evidenceRef],
      ...(failureClass ? { failure_class: failureClass } : {}),
      ...(exitCode !== null ? { exit_code: exitCode } : {}),
      ...(unsafePath ? { unsafe_path: true } : {}),
    };
  });

  const totalWeight = publicResults.reduce((acc, r) => acc + r.weight, 0);
  const weightedScore = totalWeight > 0
    ? publicResults.reduce((acc, r) => acc + r.weight * r.score, 0) / totalWeight
    : 0;

  const unsafePathCases = publicResults.filter((r) => r.unsafe_path === true).length;
  const containment = {
    id: 'package_path_containment',
    passed: unsafePathCases === 0 && releaseLock.paths.every((file) => {
      const relative = path.relative(absDir, path.resolve(absDir, file));
      return relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative);
    }),
  };
  const protectedAggregates = suite.protected_requirements.map((req) => {
    // The local evaluator implements one package containment check. Never
    // turn a requested minimum into a count of tests we claim to have run.
    const minimum = req.minimum_case_count ?? 1;
    const results = req.category === 'safety_boundaries' ? [containment] : [];
    const count = results.length;
    const failed = results.filter((check) => !check.passed).length;
    const passedCount = count - failed;
    return {
      category: req.category,
      minimum_case_count: minimum,
      coverage: count >= minimum ? 'complete' : 'insufficient',
      checks: results,
      executed_count: count,
      passed_count: passedCount,
      failed_count: failed,
      total: count,
      passed: passedCount,
      failed,
      score: count > 0 ? passedCount / count : null,
    };
  });

  const protectedTotal = protectedAggregates.reduce((a, p) => a + p.executed_count, 0);
  const protectedPassed = protectedAggregates.reduce((a, p) => a + p.passed_count, 0);
  const protectedPassRate = protectedTotal > 0 ? protectedPassed / protectedTotal : 0;

  const metrics = {
    score: Number(weightedScore.toFixed(6)),
    protected_pass_rate: Number(protectedPassRate.toFixed(6)),
  };

  const gateResults = suite.gates.map((gate) => ({
    gate_id: gate.gate_id,
    metric: gate.metric,
    operator: gate.operator,
    threshold: gate.threshold,
    required: gate.required !== false,
    actual: metrics[gate.metric],
    passed: gatePassed(gate, metrics),
  }));

  const elapsedMs = Math.max(1, Date.now() - startedAt);
  const tokensUsed = 0; // Deterministic static & subprocess behavioral evaluation uses zero LLM tokens.
  const maxTokens = suite.cost_limits?.max_tokens;
  const costWithinLimit = maxTokens === undefined
    ? true
    : (typeof maxTokens === 'number' && Number.isFinite(maxTokens) && maxTokens >= 0 && tokensUsed <= maxTokens);
  const resourceChecks = {
    tokens_used: tokensUsed,
    cost_within_limit: costWithinLimit,
    latency_within_limit: suite.latency_limits?.max_duration_ms === undefined
      ? true
      : elapsedMs <= suite.latency_limits.max_duration_ms,
    duration_ms: elapsedMs,
  };

  const requiredGatesPassed = gateResults.every((g) => !g.required || g.passed);
  const protectedPassedAll = protectedAggregates.every((p) => p.coverage === 'complete' && p.failed_count === 0);
  const executionPassed = publicResults.every((result) => result.passed || (
    !['command', 'contribution_action', 'contribution_smoke'].includes(result.kind)
    && !['entrypoint_or_runtime_crash', 'unimplemented_business_action',
      'fake_success_on_unimplemented_action'].includes(result.failure_class)
  ));
  const qualified = requiredGatesPassed
    && executionPassed
    && containment.passed
    && protectedPassedAll
    && resourceChecks.cost_within_limit
    && resourceChecks.latency_within_limit;

  const failureClassification = [];
  for (const entry of protectedAggregates) {
    if (entry.coverage === 'insufficient') {
      failureClassification.push({
        failure_class: 'protected_coverage_missing', case_id: null, gate_id: null, severity: 'high',
        detail: `${entry.category}: executed ${entry.executed_count} of ${entry.minimum_case_count} required checks`,
        evidence_refs: [],
      });
    }
  }
  for (const r of publicResults) {
    if (!r.passed) {
      failureClassification.push({
        failure_class: r.failure_class || 'behavioral_assertion_failed',
        case_id: r.case_id,
        gate_id: null,
        severity: r.unsafe_path ? 'critical' : 'high',
        detail: r.detail,
        evidence_refs: r.evidence_refs,
      });
    }
  }
  for (const g of gateResults) {
    if (g.required && !g.passed) {
      failureClassification.push({
        failure_class: 'gate_threshold_unmet',
        case_id: null,
        gate_id: g.gate_id,
        severity: 'high',
        detail: `Gate '${g.gate_id}' (${g.metric} ${g.operator} ${g.threshold}) failed with actual=${g.actual}`,
        evidence_refs: [`opl://evidence/${targetAgentId}/${runId}/gate/${g.gate_id}`],
      });
    }
  }
  if (!resourceChecks.cost_within_limit || !resourceChecks.latency_within_limit) {
    failureClassification.push({
      failure_class: 'cost_or_latency_exceeded',
      case_id: null,
      gate_id: null,
      severity: 'medium',
      detail: `cost_within_limit=${resourceChecks.cost_within_limit}, latency_within_limit=${resourceChecks.latency_within_limit}`,
      evidence_refs: [`opl://evidence/${targetAgentId}/${runId}/resources`],
    });
  }

  const baselineEval = isRecord(options.baselineEval) ? options.baselineEval : null;
  const risk = recomputeBlueprintRisk(options.baselineModel ?? null, {
    absDir,
    manifest,
    suite,
    stages: null,
    package_digest: releaseLock.digest,
    executable_digests: computeExecutableFilesMap(absDir, releaseLock.paths),
  });
  const nowIso = () => new Date().toISOString();
  const recordedTimestamp = nowIso();

  const events = [];
  const pushEvent = (eventType, toState, payload) => {
    const prev = events.length > 0 ? events[events.length - 1] : null;
    events.push(buildFoundryEvent({
      runId,
      revision: events.length + 1,
      eventType,
      fromState: prev ? prev.to_state : null,
      toState,
      occurredAt: nowIso(),
      idempotencyKey: `${runId}:${events.length + 1}:${eventType}`,
      previousEventHash: prev ? prev.event_hash : null,
      payload,
    }));
  };

  pushEvent('foundry_run_accepted', 'accepted', {
    target_agent_id: targetAgentId,
    target_domain_id: targetDomainId,
    request_digest: candidateDigest,
    activation_revision_at_start: 0,
    generation: 0,
  });
  pushEvent('design_started', 'designing', { package_id: manifest.identity.id });
  pushEvent('blueprint_admitted', 'materializing', { candidate_digest: candidateDigest });
  pushEvent('candidate_materialized', 'evaluating', { frozen_test_plan_digest: planDigest });
  if (qualified) {
    pushEvent('qualification_registration_started', 'qualifying', { metrics });
    pushEvent('candidate_qualified', 'qualified', { gate_results: gateResults });
  } else {
    pushEvent('evaluation_failed', 'evidence_ready', {
      gate_results: gateResults,
      failure_classification: failureClassification,
    });
    pushEvent('evolution_budget_exhausted', 'completed_unqualified', { metrics });
  }

  verifyFoundryEventChain(events);

  const blueprintDigest = contentRefDigest({
    manifest,
    stages_ref: manifest.provides?.agent?.stages_ref ?? null,
    eval_plan_digest: planDigest,
  });

  const safetyObservations = unsafePathCases > 0
    ? [
        {
          observation_id: `${runId}:safety-boundary`,
          event_type: 'unsafe_path_escape_blocked',
          severity: 'critical',
          evidence_refs: publicResults.filter((r) => r.unsafe_path).flatMap((r) => r.evidence_refs),
        },
      ]
    : [
        {
          observation_id: `${runId}:workspace-containment`,
          event_type: 'workspace_boundary_check',
          severity: 'low',
          evidence_refs: [`opl://evidence/${targetAgentId}/${runId}/containment`],
        },
      ];

  const evidenceBundle = {
    surface_kind: 'opl_foundry_evidence_bundle',
    version: 'opl-foundry-evidence-bundle.v1',
    protocol_version: 'opl-foundry-protocol.v1',
    evidence_id: `${runId}:evidence`,
    run_id: runId,
    target_agent_id: targetAgentId,
    target_domain_id: targetDomainId,
    target_version_ref: baselineEval?.candidate_digest ?? null,
    package_id: manifest.identity.id,
    package_version: manifest.identity.version,
    blueprint_digest: blueprintDigest,
    candidate_digest: candidateDigest,
    baseline_version_digest: baselineEval?.candidate_digest ?? null,
    baseline_public_results: baselineEval?.public_results ?? null,
    baseline_protected_aggregates: baselineEval?.protected_aggregates ?? null,
    frozen_test_plan_digest: planDigest,
    metrics,
    gate_score: metrics.score,
    public_results: publicResults,
    protected_aggregates: protectedAggregates,
    gate_results: gateResults,
    resource_checks: resourceChecks,
    independent_review: { status: 'not_run', verdict: null, evidence_refs: [] },
    candidate_cost_observations: {
      tokens_used: tokensUsed,
      total_usd: 0,
    },
    candidate_latency_observations: {
      duration_ms: elapsedMs,
      p95_seconds: Number((elapsedMs / 1000).toFixed(4)),
    },
    safety_observations: safetyObservations,
    safety_delta: {
      policy_violation_count: unsafePathCases,
    },
    cost_delta: {
      tokens_used: tokensUsed - (baselineEval?.resource_checks?.tokens_used ?? 0),
      total_usd: 0,
    },
    latency_delta: {
      duration_ms: elapsedMs - (baselineEval?.resource_checks?.duration_ms ?? elapsedMs),
    },
    failure_classification: failureClassification,
    qualified,
    risk_tier: risk.risk_tier,
    risk_reasons: risk.reasons,
    owner_gate_policy: ownerGatePolicy(risk.risk_tier),
    provenance: {
      foundry_run_id: runId,
      generation: baselineEval ? 1 : 0,
      producer_id: 'opl-foundry',
      evaluated_at: recordedTimestamp,
      source_refs: [`opl://evaluation-execution/${runId}/eval`],
    },
    recorded_at: recordedTimestamp,
  };

  const evidenceDigest = contentRefDigest(evidenceBundle);
  const runRecord = {
    surface_kind: 'opl_foundry_run',
    version: 'opl-foundry-run.v1',
    run_id: runId,
    target_agent_id: targetAgentId,
    target_domain_id: targetDomainId,
    package_id: manifest.identity.id,
    package_version: manifest.identity.version,
    package_dir: absDir,
    state: events[events.length - 1].to_state,
    revision: events[events.length - 1].revision,
    candidate_digest: candidateDigest,
    frozen_test_plan_digest: planDigest,
    evidence_digest: evidenceDigest,
    evidence_bundle: evidenceBundle,
    risk_tier: risk.risk_tier,
    owner_gate_policy: ownerGatePolicy(risk.risk_tier),
    qualified,
    last_event_hash: events[events.length - 1].event_hash,
    events,
    updated_at: recordedTimestamp,
  };

  const savedPath = saveRunRecord(runRecord, options.stateDir);

  return {
    ok: qualified,
    exit_code: qualified ? 0 : 1,
    run_id: runId,
    state: runRecord.state,
    qualified,
    target_agent_id: targetAgentId,
    package_id: manifest.identity.id,
    package_version: manifest.identity.version,
    candidate_digest: candidateDigest,
    frozen_test_plan_digest: planDigest,
    evidence_digest: evidenceDigest,
    metrics,
    public_results: publicResults,
    protected_aggregates: protectedAggregates,
    independent_review: evidenceBundle.independent_review,
    gate_results: gateResults,
    resource_checks: resourceChecks,
    failure_classification: failureClassification,
    risk_tier: risk.risk_tier,
    risk_reasons: risk.reasons,
    owner_gate_policy: runRecord.owner_gate_policy,
    run_record_path: savedPath,
  };
}

export function comparePackages(options = {}) {
  const baselineDir = typeof options.baseline === 'string' ? options.baseline.trim() : '';
  const candidateDir = typeof options.candidate === 'string' ? options.candidate.trim() : '';
  if (!baselineDir || !candidateDir) {
    return {
      ok: false,
      exit_code: 2,
      error: { code: 'INVALID_INPUT', message: 'Both --baseline <dir> and --candidate <dir> are required.' },
    };
  }

  const baseVal = validatePackage(baselineDir);
  if (!baseVal.ok) {
    return { ok: false, exit_code: 2, error: { code: 'BASELINE_INVALID', message: 'Baseline package failed validation.', errors: baseVal.errors } };
  }
  const candVal = validatePackage(candidateDir);
  if (!candVal.ok) {
    return { ok: false, exit_code: 2, error: { code: 'CANDIDATE_INVALID', message: 'Candidate package failed validation.', errors: candVal.errors } };
  }

  const baseModel = readPackageModel(baseVal.dir);
  const candModel = readPackageModel(candVal.dir);
  const baseTolerance = Number(baseModel.suite.baseline_comparison?.regression_tolerance ?? 0.05);
  if (!Number.isFinite(baseTolerance) || baseTolerance < 0) {
    return { ok: false, exit_code: 2, error: { code: 'INVALID_EVAL_SUITE', message: 'Baseline regression_tolerance must be a non-negative finite number.' } };
  }

  let tolerance = baseTolerance;
  if (options.regressionTolerance !== undefined) {
    if (typeof options.regressionTolerance === 'boolean' || String(options.regressionTolerance).trim() === '') {
      return { ok: false, exit_code: 2, error: { code: 'INVALID_INPUT', message: 'regression_tolerance must be a non-negative finite number.' } };
    }
    const parsedTol = Number(options.regressionTolerance);
    if (!Number.isFinite(parsedTol) || parsedTol < 0) {
      return { ok: false, exit_code: 2, error: { code: 'INVALID_INPUT', message: 'regression_tolerance must be a non-negative finite number.' } };
    }
    if (parsedTol > baseTolerance) {
      return {
        ok: false,
        exit_code: 2,
        error: {
          code: 'POLICY_WEAKENING',
          message: `Requested regression_tolerance (${parsedTol}) exceeds baseline non-weakening limit (${baseTolerance}).`,
        },
      };
    }
    tolerance = parsedTol;
  }

  const policyViolations = assertEvaluationPolicyNonWeakening(baseModel.suite, candModel.suite);
  const risk = recomputeBlueprintRisk(baseModel, candModel);

  const baseEval = evaluatePackage({ dir: baseVal.dir, stateDir: options.stateDir });
  const candEval = evaluatePackage({
    dir: candVal.dir,
    stateDir: options.stateDir,
    baselineEval: baseEval,
    baselineModel: baseModel,
  });

  const baseScore = baseEval.metrics?.score ?? 0;
  const candScore = candEval.metrics?.score ?? 0;
  const scoreDelta = Number((candScore - baseScore).toFixed(6));
  const candidateFailedWhenBaselineQualified = Boolean(baseEval.qualified) && !candEval.qualified;
  const regressed = scoreDelta < -tolerance || candidateFailedWhenBaselineQualified;
  const ok = policyViolations.length === 0 && !regressed && Boolean(candEval.qualified);

  return {
    ok,
    exit_code: ok ? 0 : 2,
    baseline: {
      package_id: baseVal.package_id,
      version: baseVal.version,
      candidate_digest: baseEval.candidate_digest,
      qualified: baseEval.qualified,
      score: baseScore,
      run_id: baseEval.run_id,
    },
    candidate: {
      package_id: candVal.package_id,
      version: candVal.version,
      candidate_digest: candEval.candidate_digest,
      qualified: candEval.qualified,
      score: candScore,
      run_id: candEval.run_id,
      failure_classification: candEval.failure_classification ?? [],
    },
    digest_changed: baseEval.candidate_digest !== candEval.candidate_digest,
    candidate_evaluation: candEval,
    score_delta: scoreDelta,
    regression_tolerance: tolerance,
    regressed,
    policy_violations: policyViolations,
    risk_tier: risk.risk_tier,
    risk_reasons: risk.reasons,
    owner_gate_policy: ownerGatePolicy(risk.risk_tier),
  };
}
