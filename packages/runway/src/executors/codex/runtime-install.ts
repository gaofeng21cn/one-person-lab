import fs from 'node:fs/promises';
import { existsSync, statSync } from 'node:fs';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { acquireAdvisoryLock, KernelError } from '@opl/core';
import { RunwayError } from '../../errors.ts';
import { compareLooseSemver, readEnginePreferences } from '../engine-preferences.ts';
import { inspectEngineSlots, stageAndActivateEngineSlot } from '../engine-slots.ts';
import { codexRuntimeRoot, managedCodexBinary, resolveCodexBinary, resolveCodexFromRuntime } from './binary.ts';
import { probeLatestCodexRelease, stageCodexPayload } from './runtime-payload.ts';
import { activateLegacyCodexGeneration } from './runtime-pending.ts';
import { checkCodexExecutable, verifyCodexAppServer } from './runtime-probe.ts';

export type CodexInstallLockOptions = {
  readonly timeoutMs?: number;
  readonly signal?: AbortSignal;
  readonly fetchImpl?: typeof fetch;
  readonly forceManaged?: boolean;
  readonly checkUpdate?: boolean;
  readonly ignoreQuarantine?: boolean;
};

async function withInstallLock<T>(root: string, run: () => Promise<T>, options: CodexInstallLockOptions): Promise<T> {
  const timeoutMs = options.timeoutMs ?? 10 * 60_000;
  if (!Number.isFinite(timeoutMs) || timeoutMs < 0) throw new RunwayError('INVALID_INPUT', 'Invalid Codex install lock timeout.');
  await fs.mkdir(root, { recursive: true });
  const deadline = performance.now() + timeoutMs;
  const busy = () => new RunwayError('CODEX_INSTALL_BUSY', 'Could not acquire the Codex installation lock.', { timeout_ms: timeoutMs });
  for (;;) {
    if (options.signal?.aborted) throw busy();
    let lock;
    try {
      // Healthy downloads can outlive the default stale-lock interval.
      lock = acquireAdvisoryLock(path.join(root, 'codex-install.lock'), { preserveLiveHolder: true });
    } catch (error) {
      if (!(error instanceof KernelError) || error.code !== 'LOCK_CONTENTION') throw error;
      const remaining = deadline - performance.now();
      if (remaining <= 0) throw busy();
      try {
        await delay(Math.min(250, remaining), undefined, { signal: options.signal });
      } catch (waitErr) {
        if (options.signal?.aborted) throw busy();
        throw waitErr;
      }
      if (performance.now() >= deadline) throw busy();
      continue;
    }
    try {
      return await run();
    } finally {
      lock.release();
    }
  }
}

async function installCodexSlot(
  env: NodeJS.ProcessEnv,
  options: {
    readonly fetchImpl?: typeof fetch;
    readonly preferOnlineOverSeed?: boolean;
  } = {},
) {
  const root = codexRuntimeRoot(env);
  const active = managedCodexBinary(env);
  const stagingRoot = path.join(root, 'staging');
  const binDir = path.dirname(active);
  await fs.mkdir(root, { recursive: true });
  const rootReal = await fs.realpath(root);
  for (const dir of [stagingRoot, path.dirname(binDir), binDir]) {
    await fs.mkdir(dir, { recursive: true });
    if (!(await fs.realpath(dir)).startsWith(rootReal + path.sep)) {
      throw new Error('Codex runtime directory resolves outside the OPL runtime.');
    }
  }

  const stage = await fs.mkdtemp(path.join(stagingRoot, '.prepare-codex-'));
  try {
    const payload = await stageCodexPayload(stage, env, options.fetchImpl ?? fetch, {
      preferOnlineOverSeed: options.preferOnlineOverSeed,
    });
    const relativeBinary = path.relative(payload.vendorRoot, payload.binary);
    // Smoke-verify isolated Codex App Server handshake & version BEFORE switching current symlink.
    const verifiedVersion = await verifyCodexAppServer(payload.binary, env);
    if (verifiedVersion !== payload.version) {
      throw new Error('Codex executable version differs from its package.');
    }
    const activated = await stageAndActivateEngineSlot({
      runtimeRoot: root,
      engineId: 'codex',
      version: verifiedVersion,
      sourceDir: payload.vendorRoot,
      binaryRelPath: relativeBinary,
      source: payload.source,
    });
    return {
      status: 'installed' as const,
      runtime_binary_path: activated.compatBinaryPath || active,
      version: verifiedVersion,
      slot_version: activated.version,
      previous_version: activated.previousVersion,
      source: payload.source,
    };
  } finally {
    await fs.rm(stage, { recursive: true, force: true });
  }
}

function configuredRuntime(env: NodeJS.ProcessEnv, options: { forceManaged?: boolean } = {}) {
  // The App can export the stable OPL executable before first install.
  const configured = env.OPL_CODEX_BIN?.trim();
  const autoPinnedByDesktop =
    env.OPL_CODEX_RUNTIME_SOURCE === 'opl_managed_current'
    || env.OPL_CODEX_RUNTIME_SOURCE === 'opl_desktop_discovered';
  if (configured && !autoPinnedByDesktop) {
    if (path.resolve(configured) === managedCodexBinary(env)) {
      const entry = statSync(configured, { throwIfNoEntry: false });
      if (!entry || entry.isFile()) {
        return resolveCodexFromRuntime(env);
      }
    }
    return resolveCodexBinary(undefined, env);
  }

  if (!options.forceManaged && readEnginePreferences(env).engine_source === 'external') {
    return resolveCodexBinary(undefined, env, { sourceMode: 'external' });
  }
  // In Managed-First mode, ensureCodexRuntime targets the OPL-managed slot rather than
  // letting an older external PATH binary prevent installing the managed engine.
  return resolveCodexFromRuntime(env);
}

export async function ensureCodexRuntime(
  env: NodeJS.ProcessEnv = process.env,
  options: CodexInstallLockOptions = {},
) {
  const root = codexRuntimeRoot(env);
  return withInstallLock(root, async () => {
    await activateLegacyCodexGeneration(root, env);

    const candidate = configuredRuntime(env, { forceManaged: options.forceManaged });
    let currentVerifiedVersion: string | null = null;
    if (candidate) {
      try {
        currentVerifiedVersion = await verifyCodexAppServer(candidate.path, env);
        if (!options.checkUpdate || path.resolve(candidate.path) !== managedCodexBinary(env)) {
          return {
            status: 'already_available' as const,
            runtime_binary_path: candidate.path,
            version: currentVerifiedVersion,
            source: candidate.source,
          };
        }
      } catch (error) {
        if (path.resolve(candidate.path) !== managedCodexBinary(env)) throw error;
      }
    }

    const slotInspection = await inspectEngineSlots({ runtimeRoot: root, engineId: 'codex' });
    const hasExistingManagedSlot = Boolean(currentVerifiedVersion || slotInspection.current_version);

    if (options.checkUpdate && currentVerifiedVersion) {
      const latest = await probeLatestCodexRelease(env, options.fetchImpl ?? fetch, {
        preferOnlineOverSeed: true,
      });
      if (!options.ignoreQuarantine && slotInspection.quarantined_versions.includes(latest.version)) {
        return {
          status: 'quarantined_skipped' as const,
          runtime_binary_path: candidate!.path,
          version: currentVerifiedVersion,
          skipped_version: latest.version,
          source: candidate!.source,
        };
      }
      if (compareLooseSemver(latest.version, currentVerifiedVersion) <= 0) {
        return {
          status: 'already_available' as const,
          runtime_binary_path: candidate!.path,
          version: currentVerifiedVersion,
          source: candidate!.source,
        };
      }
    }

    return installCodexSlot(env, {
      fetchImpl: options.fetchImpl,
      preferOnlineOverSeed: options.checkUpdate === true && hasExistingManagedSlot,
    });
  }, options);
}

export async function readActiveCodexPath(env: NodeJS.ProcessEnv = process.env): Promise<string | null> {
  const configured = env.OPL_CODEX_BIN?.trim();
  const autoPinnedByDesktop =
    env.OPL_CODEX_RUNTIME_SOURCE === 'opl_managed_current'
    || env.OPL_CODEX_RUNTIME_SOURCE === 'opl_desktop_discovered';
  if (configured && !autoPinnedByDesktop && path.resolve(configured) === managedCodexBinary(env)) {
    const entry = statSync(configured, { throwIfNoEntry: false });
    if (!entry || entry.isFile()) {
      const runtimeBin = resolveCodexFromRuntime(env);
      return runtimeBin && await checkCodexExecutable(runtimeBin.path, env) ? runtimeBin.path : null;
    }
  }
  const selected = resolveCodexBinary(undefined, env);
  return selected && await checkCodexExecutable(selected.path, env) ? selected.path : null;
}

export async function activateCodexRuntime(env: NodeJS.ProcessEnv = process.env, options: CodexInstallLockOptions = {}) {
  const root = codexRuntimeRoot(env);
  const pending = path.join(root, 'pending-codex-generation.json');
  let deferred = false;
  if (existsSync(pending)) {
    deferred = await withInstallLock(root, () => activateLegacyCodexGeneration(root, env), options) === 'deferred_same_app_instance';
  }
  const binary = await readActiveCodexPath(env);
  return {
    status: deferred ? 'deferred_same_app_instance' as const : binary ? 'active' as const : 'unavailable' as const,
    runtime_binary_path: binary,
  };
}
