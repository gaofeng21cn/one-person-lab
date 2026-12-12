import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  SHA256_DIGEST_RE,
  canonicalJsonText,
  contentRefDigest,
  isSafeSingleSegmentId,
  resolveContainedPath,
  sha256Digest,
} from './canonical.mjs';

const WAIT_BUF = new Int32Array(new SharedArrayBuffer(4));
const activeLockDepthByDir = new Map();

function sleepSync(ms) {
  Atomics.wait(WAIT_BUF, 0, 0, ms);
}

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return Boolean(err && err.code === 'EPERM');
  }
}

function readPidStartSignature(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return null;
  if (process.platform === 'linux') {
    try {
      const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
      const idx = stat.lastIndexOf(')');
      if (idx < 0) return null;
      return stat.slice(idx + 1).trim().split(/\s+/)[19] ?? null;
    } catch {
      return null;
    }
  }
  if (process.platform === 'darwin' || process.platform === 'freebsd') {
    try {
      const res = spawnSync('/bin/ps', ['-p', String(pid), '-o', 'lstart='], {
        encoding: 'utf8',
        timeout: 1500,
      });
      const out = (res.stdout || '').trim();
      return res.status === 0 && out.length > 0 ? out : null;
    } catch {
      return null;
    }
  }
  return null;
}

export function resolveFoundryStateDir(explicitStateDir) {
  const custom = typeof explicitStateDir === 'string' && explicitStateDir.trim() ? explicitStateDir.trim() : null;
  const envState = process.env.OPL_STATE_DIR?.trim() || null;
  const base = custom
    ? path.resolve(custom)
    : envState
      ? path.resolve(envState)
      : path.join(process.env.HOME?.trim() || os.homedir(), '.opl', 'state');
  return path.join(base, 'foundry');
}

function ensureRegistryDirs(stateDir) {
  const root = resolveFoundryStateDir(stateDir);
  const runsDir = path.join(root, 'runs');
  const versionsDir = path.join(root, 'versions');
  const activationsDir = path.join(root, 'activations');
  fs.mkdirSync(runsDir, { recursive: true });
  fs.mkdirSync(versionsDir, { recursive: true });
  fs.mkdirSync(activationsDir, { recursive: true });
  return { root, runsDir, versionsDir, activationsDir };
}

function assertSafeId(value, label) {
  if (!isSafeSingleSegmentId(value)) {
    throw new Error(`Invalid ${label} '${String(value)}': must match single-segment safe identifier.`);
  }
}

function writeJsonAtomic(filePath, data) {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const nonce = crypto.randomBytes(4).toString('hex');
  const tmpPath = path.join(dir, `.${path.basename(filePath)}.tmp-${process.pid}-${Date.now()}-${nonce}`);
  const payload = Buffer.from(`${JSON.stringify(data, null, 2)}\n`, 'utf8');
  let fd = null;
  try {
    fd = fs.openSync(tmpPath, 'wx', 0o600);
    fs.writeFileSync(fd, payload);
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = null;
    fs.renameSync(tmpPath, filePath);
  } catch (err) {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {
        // ignore close failure
      }
    }
    try {
      if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
    } catch {
      // ignore cleanup failure
    }
    throw err;
  }
}

export function withFoundryRegistryLock(stateDir, fn, { timeoutMs = 10_000, staleMs = 60_000, pollMs = 20 } = {}) {
  const { root } = ensureRegistryDirs(stateDir);
  const lockKey = path.resolve(root);
  const depth = activeLockDepthByDir.get(lockKey) ?? 0;
  if (depth > 0) {
    activeLockDepthByDir.set(lockKey, depth + 1);
    try {
      return fn();
    } finally {
      activeLockDepthByDir.set(lockKey, depth);
    }
  }

  const lockPath = path.join(lockKey, '.registry.lock');
  const token = `${process.pid}:${Date.now()}:${crypto.randomBytes(6).toString('hex')}`;
  const selfStart = readPidStartSignature(process.pid);
  const deadline = Date.now() + timeoutMs;

  while (true) {
    try {
      const fd = fs.openSync(lockPath, 'wx', 0o600);
      try {
        const meta = JSON.stringify({
          pid: process.pid,
          start_sig: selfStart,
          token,
          acquired_at: Date.now(),
        });
        fs.writeFileSync(fd, meta, 'utf8');
        fs.fsyncSync(fd);
      } finally {
        fs.closeSync(fd);
      }
      break;
    } catch (err) {
      if (!err || err.code !== 'EEXIST') throw err;
      let reclaim = false;
      try {
        const parsed = JSON.parse(fs.readFileSync(lockPath, 'utf8'));
        const holderPid = Number(parsed?.pid);
        const ageMs = Date.now() - Number(parsed?.acquired_at ?? 0);
        if (!isPidAlive(holderPid)) {
          reclaim = true;
        } else if (parsed?.start_sig) {
          const liveSig = readPidStartSignature(holderPid);
          if (liveSig && liveSig !== parsed.start_sig) {
            reclaim = true;
          }
        } else if (ageMs > staleMs) {
          reclaim = true;
        }
      } catch {
        try {
          const st = fs.statSync(lockPath);
          if (Date.now() - st.mtimeMs > staleMs) reclaim = true;
        } catch {
          // lock vanished
        }
      }
      if (reclaim) {
        try {
          fs.unlinkSync(lockPath);
          continue;
        } catch {
          // raced with another process
        }
      }
      if (Date.now() >= deadline) {
        throw new Error(`FOUNDRY_REGISTRY_LOCK_TIMEOUT: timed out acquiring ${lockPath}`);
      }
      sleepSync(pollMs);
    }
  }

  activeLockDepthByDir.set(lockKey, 1);
  try {
    return fn();
  } finally {
    activeLockDepthByDir.delete(lockKey);
    try {
      const current = JSON.parse(fs.readFileSync(lockPath, 'utf8'));
      if (current?.token === token) {
        fs.unlinkSync(lockPath);
      }
    } catch {
      // already cleaned up
    }
  }
}

export function saveRunRecord(runRecord, stateDir) {
  assertSafeId(runRecord?.run_id, 'run_id');
  return withFoundryRegistryLock(stateDir, () => {
    const { runsDir } = ensureRegistryDirs(stateDir);
    const runPath = resolveContainedPath(runsDir, `${runRecord.run_id}.json`);
    writeJsonAtomic(runPath, runRecord);
    return runPath;
  });
}

export function loadRunRecord(runId, stateDir) {
  assertSafeId(runId, 'run_id');
  const { runsDir } = ensureRegistryDirs(stateDir);
  const runPath = resolveContainedPath(runsDir, `${runId}.json`);
  if (!fs.existsSync(runPath)) return null;
  return JSON.parse(fs.readFileSync(runPath, 'utf8'));
}

export function loadVersionRecord(targetAgentId, versionDigest, stateDir) {
  assertSafeId(targetAgentId, 'target_agent_id');
  if (typeof versionDigest !== 'string' || !SHA256_DIGEST_RE.test(versionDigest)) return null;
  const { versionsDir } = ensureRegistryDirs(stateDir);
  const versionFile = resolveContainedPath(versionsDir, targetAgentId, `${versionDigest.replace('sha256:', '')}.json`);
  if (!fs.existsSync(versionFile)) return null;
  return JSON.parse(fs.readFileSync(versionFile, 'utf8'));
}

export function loadActivationPointer(targetAgentId, stateDir) {
  assertSafeId(targetAgentId, 'target_agent_id');
  const { activationsDir } = ensureRegistryDirs(stateDir);
  const ptrPath = resolveContainedPath(activationsDir, `${targetAgentId}.json`);
  if (!fs.existsSync(ptrPath)) {
    return {
      surface_kind: 'opl_foundry_activation_pointer',
      version: 'opl-foundry-activation-pointer.v1',
      target_agent_id: targetAgentId,
      revision: 0,
      active_version: null,
      active_version_digest: null,
      active_run_id: null,
      history: [],
      updated_at: null,
    };
  }
  return JSON.parse(fs.readFileSync(ptrPath, 'utf8'));
}

export function promotePackage(options = {}) {
  const targetAgentId = typeof options.targetAgentId === 'string' ? options.targetAgentId.trim() : '';
  const runId = typeof options.runId === 'string' ? options.runId.trim() : '';
  if (!targetAgentId || !runId) {
    return {
      ok: false,
      exit_code: 2,
      error: {
        code: 'INVALID_INPUT',
        message: 'promote requires <targetAgentId> and --run-id <runId>.',
      },
    };
  }
  if (!isSafeSingleSegmentId(targetAgentId)) {
    return {
      ok: false,
      exit_code: 2,
      error: {
        code: 'INVALID_ID',
        message: `Invalid target_agent_id '${targetAgentId}': must be a single-segment safe identifier.`,
      },
    };
  }
  if (!isSafeSingleSegmentId(runId)) {
    return {
      ok: false,
      exit_code: 2,
      error: {
        code: 'INVALID_ID',
        message: `Invalid run_id '${runId}': must be a single-segment safe identifier.`,
      },
    };
  }

  return withFoundryRegistryLock(options.stateDir, () => {
    const runRecord = loadRunRecord(runId, options.stateDir);
    if (!runRecord) {
      return {
        ok: false,
        exit_code: 2,
        error: { code: 'RUN_NOT_FOUND', message: `Foundry run '${runId}' not found.` },
      };
    }

    if (runRecord.target_agent_id !== targetAgentId && runRecord.package_id !== targetAgentId) {
      return {
        ok: false,
        exit_code: 2,
        error: {
          code: 'TARGET_MISMATCH',
          message: `Run '${runId}' belongs to '${runRecord.target_agent_id}', not '${targetAgentId}'.`,
        },
      };
    }

    if (!runRecord.qualified || runRecord.state !== 'qualified') {
      return {
        ok: false,
        exit_code: 2,
        error: {
          code: 'NOT_QUALIFIED',
          message: `Run '${runId}' is in state '${runRecord.state}' and cannot be promoted.`,
        },
      };
    }

    const requireOwnerGate = runRecord.owner_gate_policy?.active_owner_required ?? (runRecord.risk_tier !== 'low');
    const receiptRef = typeof options.authorityReceiptRef === 'string' ? options.authorityReceiptRef.trim() : '';
    if (requireOwnerGate && !receiptRef) {
      return {
        ok: false,
        exit_code: 2,
        error: {
          code: 'OWNER_GATE_REQUIRED',
          message: `Promotion for risk_tier='${runRecord.risk_tier}' requires --authority-receipt-ref <ref>.`,
        },
      };
    }

    const pointer = loadActivationPointer(targetAgentId, options.stateDir);
    if (options.expectedRevision !== undefined) {
      const expected = Number(options.expectedRevision);
      if (!Number.isInteger(expected) || expected < 0) {
        return { ok: false, exit_code: 2, error: { code: 'INVALID_REVISION', message: 'expected_revision must be non-negative integer.' } };
      }
      if (expected !== pointer.revision) {
        return {
          ok: false,
          exit_code: 2,
          error: {
            code: 'REVISION_CONFLICT',
            message: `Activation revision conflict for '${targetAgentId}': expected ${expected}, current ${pointer.revision}.`,
          },
        };
      }
    }

    const dirs = ensureRegistryDirs(options.stateDir);
    const pkgVersion = typeof options.pkgVersion === 'string' && options.pkgVersion.trim()
      ? options.pkgVersion.trim()
      : runRecord.package_version;
    const now = new Date().toISOString();

    const versionBase = {
      surface_kind: 'opl_foundry_agent_version',
      version: 'opl-foundry-agent-version.v1',
      target_agent_id: targetAgentId,
      package_version: pkgVersion,
      run_id: runId,
      candidate_digest: runRecord.candidate_digest,
      frozen_test_plan_digest: runRecord.frozen_test_plan_digest,
      evidence_digest: runRecord.evidence_digest,
      authority_receipt_ref: receiptRef || null,
      created_at: now,
    };
    const versionDigest = contentRefDigest(versionBase);
    if (!SHA256_DIGEST_RE.test(versionDigest)) {
      return {
        ok: false,
        exit_code: 2,
        error: { code: 'INVALID_ID', message: 'Computed version digest is invalid.' },
      };
    }

    const nextRevision = pointer.revision + 1;

    // Step 1: Write and verify new version record on disk first
    const versionRecord = {
      ...versionBase,
      version_digest: versionDigest,
      activation_status: 'active',
      activation_revision: nextRevision,
      activated_at: now,
      superseded_at: null,
      superseded_by_version_digest: null,
    };
    const versionFile = resolveContainedPath(dirs.versionsDir, targetAgentId, `${versionDigest.replace('sha256:', '')}.json`);
    writeJsonAtomic(versionFile, versionRecord);

    // Step 2: Seal and readback-verify the promoted Run record BEFORE updating the live activation pointer
    const lastEv = runRecord.events[runRecord.events.length - 1];
    const actEvBase = {
      surface_kind: 'opl_foundry_run_event',
      version: 'opl-foundry-run-event.v1',
      event_id: `${runId}:${runRecord.events.length + 1}`,
      run_id: runId,
      revision: runRecord.events.length + 1,
      event_type: 'activation_completed',
      from_state: lastEv.to_state,
      to_state: 'completed_active',
      occurred_at: now,
      idempotency_key: `${runId}:promote:${nextRevision}`,
      previous_event_hash: lastEv.event_hash,
      payload: { version_digest: versionDigest, activation_revision: nextRevision },
    };
    const actEv = {
      ...actEvBase,
      event_hash: sha256Digest(Buffer.from(canonicalJsonText(actEvBase), 'utf8')),
    };
    saveRunRecord(
      {
        ...runRecord,
        state: 'completed_active',
        active_status: 'active',
        revision: actEv.revision,
        version_digest: versionDigest,
        last_event_hash: actEv.event_hash,
        events: [...runRecord.events, actEv],
        updated_at: now,
      },
      options.stateDir,
    );

    const verifiedRun = loadRunRecord(runId, options.stateDir);
    if (!verifiedRun || verifiedRun.state !== 'completed_active' || verifiedRun.version_digest !== versionDigest) {
      throw new Error(`Failed to verify sealed Foundry run '${runId}' prior to switching activation pointer.`);
    }

    // Step 3: Atomically switch activation pointer
    const nextPointer = {
      ...pointer,
      revision: nextRevision,
      active_version: pkgVersion,
      active_version_digest: versionDigest,
      active_run_id: runId,
      authority_receipt_ref: receiptRef || null,
      history: [
        ...(Array.isArray(pointer.history) ? pointer.history : []),
        {
          revision: nextRevision,
          action: 'promote',
          package_version: pkgVersion,
          version_digest: versionDigest,
          run_id: runId,
          previous_version_digest: pointer.active_version_digest ?? null,
          previous_run_id: pointer.active_run_id ?? null,
          authority_receipt_ref: receiptRef || null,
          updated_at: now,
        },
      ],
      updated_at: now,
    };

    const ptrPath = resolveContainedPath(dirs.activationsDir, `${targetAgentId}.json`);
    writeJsonAtomic(ptrPath, nextPointer);

    // Step 4: Explicitly demote superseded prior Version & Run metadata
    if (pointer.active_version_digest && pointer.active_version_digest !== versionDigest) {
      const priorVer = loadVersionRecord(targetAgentId, pointer.active_version_digest, options.stateDir);
      if (priorVer) {
        const priorVerFile = resolveContainedPath(
          dirs.versionsDir,
          targetAgentId,
          `${pointer.active_version_digest.replace('sha256:', '')}.json`,
        );
        writeJsonAtomic(priorVerFile, {
          ...priorVer,
          activation_status: 'superseded',
          superseded_at: now,
          superseded_by_version_digest: versionDigest,
        });
      }
    }
    if (pointer.active_run_id && pointer.active_run_id !== runId) {
      const priorRun = loadRunRecord(pointer.active_run_id, options.stateDir);
      if (priorRun) {
        saveRunRecord(
          {
            ...priorRun,
            active_status: 'superseded',
            superseded_by_run_id: runId,
            superseded_at: now,
            updated_at: now,
          },
          options.stateDir,
        );
      }
    }

    return {
      ok: true,
      exit_code: 0,
      target_agent_id: targetAgentId,
      revision: nextRevision,
      active_version: pkgVersion,
      version_digest: versionDigest,
      run_id: runId,
      activation_pointer_path: ptrPath,
    };
  });
}

export function rollbackPackage(options = {}) {
  const targetAgentId = typeof options.targetAgentId === 'string' ? options.targetAgentId.trim() : '';
  if (!targetAgentId) {
    return {
      ok: false,
      exit_code: 2,
      error: { code: 'INVALID_INPUT', message: 'rollback requires <targetAgentId>.' },
    };
  }
  if (!isSafeSingleSegmentId(targetAgentId)) {
    return {
      ok: false,
      exit_code: 2,
      error: {
        code: 'INVALID_ID',
        message: `Invalid target_agent_id '${targetAgentId}': must be a single-segment safe identifier.`,
      },
    };
  }

  const receiptRef = typeof options.authorityReceiptRef === 'string' ? options.authorityReceiptRef.trim() : '';
  if (!receiptRef) {
    return {
      ok: false,
      exit_code: 2,
      error: {
        code: 'OWNER_GATE_REQUIRED',
        message: 'Rollback is an authority operation and requires --authority-receipt-ref <ref>.',
      },
    };
  }

  return withFoundryRegistryLock(options.stateDir, () => {
    const pointer = loadActivationPointer(targetAgentId, options.stateDir);
    if (pointer.revision === 0 || !Array.isArray(pointer.history) || pointer.history.length === 0) {
      return {
        ok: false,
        exit_code: 2,
        error: { code: 'NO_ACTIVE_VERSION', message: `No active activation pointer exists for '${targetAgentId}'.` },
      };
    }

    if (options.expectedRevision !== undefined) {
      const expected = Number(options.expectedRevision);
      if (!Number.isInteger(expected) || expected < 0) {
        return { ok: false, exit_code: 2, error: { code: 'INVALID_REVISION', message: 'expected_revision must be non-negative integer.' } };
      }
      if (expected !== pointer.revision) {
        return {
          ok: false,
          exit_code: 2,
          error: {
            code: 'REVISION_CONFLICT',
            message: `Activation revision conflict for '${targetAgentId}': expected ${expected}, current ${pointer.revision}.`,
          },
        };
      }
    }

    let targetEntry = null;
    if (typeof options.versionDigest === 'string' && options.versionDigest.trim()) {
      const digest = options.versionDigest.trim();
      targetEntry = [...pointer.history].reverse().find((h) => h.version_digest === digest) ?? null;
    } else if (typeof options.toVersion === 'string' && options.toVersion.trim()) {
      const ver = options.toVersion.trim();
      targetEntry = [...pointer.history].reverse().find((h) => h.package_version === ver) ?? null;
    } else {
      targetEntry = [...pointer.history]
        .reverse()
        .find((h) => h.version_digest !== pointer.active_version_digest) ?? null;
    }

    if (!targetEntry) {
      return {
        ok: false,
        exit_code: 2,
        error: {
          code: 'ROLLBACK_TARGET_NOT_FOUND',
          message: `No matching prior version found in history for '${targetAgentId}'.`,
        },
      };
    }

    const dirs = ensureRegistryDirs(options.stateDir);
    const targetVersionRecord = loadVersionRecord(targetAgentId, targetEntry.version_digest, options.stateDir);
    if (!targetVersionRecord || targetVersionRecord.version_digest !== targetEntry.version_digest) {
      return {
        ok: false,
        exit_code: 2,
        error: {
          code: 'ROLLBACK_TARGET_CORRUPT',
          message: `Target version record '${targetEntry.version_digest}' is missing or unverified on disk.`,
        },
      };
    }

    const now = new Date().toISOString();
    const nextRevision = pointer.revision + 1;

    // Step 1: Mark restored target Version & Run active before switching pointer
    const targetVerFile = resolveContainedPath(
      dirs.versionsDir,
      targetAgentId,
      `${targetEntry.version_digest.replace('sha256:', '')}.json`,
    );
    writeJsonAtomic(targetVerFile, {
      ...targetVersionRecord,
      activation_status: 'active',
      activation_revision: nextRevision,
      restored_at: now,
    });
    if (targetEntry.run_id) {
      const targetRun = loadRunRecord(targetEntry.run_id, options.stateDir);
      if (targetRun) {
        saveRunRecord(
          {
            ...targetRun,
            active_status: 'active',
            restored_at: now,
            updated_at: now,
          },
          options.stateDir,
        );
      }
    }

    // Step 2: Switch activation pointer
    const nextPointer = {
      ...pointer,
      revision: nextRevision,
      active_version: targetEntry.package_version,
      active_version_digest: targetEntry.version_digest,
      active_run_id: targetEntry.run_id,
      authority_receipt_ref: receiptRef,
      history: [
        ...pointer.history,
        {
          revision: nextRevision,
          action: 'rollback',
          package_version: targetEntry.package_version,
          version_digest: targetEntry.version_digest,
          run_id: targetEntry.run_id,
          rolled_back_from_version_digest: pointer.active_version_digest ?? null,
          rolled_back_from_run_id: pointer.active_run_id ?? null,
          authority_receipt_ref: receiptRef,
          reason: typeof options.reason === 'string' ? options.reason : null,
          updated_at: now,
        },
      ],
      updated_at: now,
    };

    const ptrPath = resolveContainedPath(dirs.activationsDir, `${targetAgentId}.json`);
    writeJsonAtomic(ptrPath, nextPointer);

    // Step 3: Demote outgoing active Version & Run to rolled_back
    if (pointer.active_version_digest && pointer.active_version_digest !== targetEntry.version_digest) {
      const outgoingVer = loadVersionRecord(targetAgentId, pointer.active_version_digest, options.stateDir);
      if (outgoingVer) {
        const outgoingVerFile = resolveContainedPath(
          dirs.versionsDir,
          targetAgentId,
          `${pointer.active_version_digest.replace('sha256:', '')}.json`,
        );
        writeJsonAtomic(outgoingVerFile, {
          ...outgoingVer,
          activation_status: 'rolled_back',
          rolled_back_at: now,
          rolled_back_to_version_digest: targetEntry.version_digest,
        });
      }
    }
    if (pointer.active_run_id && pointer.active_run_id !== targetEntry.run_id) {
      const outgoingRun = loadRunRecord(pointer.active_run_id, options.stateDir);
      if (outgoingRun) {
        saveRunRecord(
          {
            ...outgoingRun,
            active_status: 'rolled_back',
            rolled_back_at: now,
            rolled_back_to_run_id: targetEntry.run_id,
            updated_at: now,
          },
          options.stateDir,
        );
      }
    }

    return {
      ok: true,
      exit_code: 0,
      target_agent_id: targetAgentId,
      revision: nextRevision,
      restored_version: targetEntry.package_version,
      restored_version_digest: targetEntry.version_digest,
      authority_receipt_ref: receiptRef,
      activation_pointer_path: ptrPath,
    };
  });
}
