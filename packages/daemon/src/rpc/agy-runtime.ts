import path from 'node:path';
import {
  ensureAgyRuntime,
  importAgyRuntime,
  managedAgyBinary,
  observedAgyVersion,
  readActiveAgyPath,
} from '@opl/runway';
import { DaemonRpcError } from '../errors.ts';

export const agyInstallAction = {
  action_id: 'agy_install',
  owner: 'one-person-lab',
  label: 'Install the local Antigravity runtime',
  delegated_surface: 'app.agyRuntime.ensure',
  mutates: 'local_agy_runtime',
  payload_fields: ['confirmed', 'full_runtime_root', 'force_managed'],
  confirmation_required: true,
  dry_run_supported: true,
};

export const agyImportAction = {
  action_id: 'agy_import',
  owner: 'one-person-lab',
  label: 'Import a local Antigravity archive or binary',
  delegated_surface: 'app.agyRuntime.import',
  mutates: 'local_agy_runtime',
  payload_fields: ['confirmed', 'source_path', 'expected_sha256'],
  confirmation_required: true,
  dry_run_supported: true,
};

export function readAgyRuntime(env: NodeJS.ProcessEnv = process.env) {
  const binary = readActiveAgyPath(env);
  return {
    runtime_activation: {
      status: binary ? 'active' as const : 'unavailable' as const,
      agy: {
        runtime_binary_path: binary,
        managed_binary_path: managedAgyBinary(env),
        installed_version: binary ? observedAgyVersion(binary) : null,
      },
    },
  };
}

export async function executeAgyInstall(
  payload: Record<string, unknown>,
  dryRun: boolean,
) {
  const fullRoot = payload.full_runtime_root;
  if (fullRoot != null && (typeof fullRoot !== 'string' || !path.isAbsolute(fullRoot))) {
    throw new DaemonRpcError(-32602, 'INVALID_INPUT', 'A Full installation requires its absolute runtime directory.');
  }
  if (!dryRun && payload.confirmed !== true) {
    throw new DaemonRpcError(-32602, 'CONFIRMATION_REQUIRED', 'Confirm installation of the local Antigravity runtime.');
  }

  const env = { ...process.env };
  if (Object.hasOwn(payload, 'full_runtime_root')) {
    delete env.OPL_FIRST_RUN_AGY_ARCHIVE;
    delete env.OPL_FIRST_RUN_AGY_SHA256;
    delete env.OPL_FIRST_RUN_AGY_VERSION;
    if (fullRoot) env.OPL_FULL_RUNTIME_HOME = fullRoot;
    else delete env.OPL_FULL_RUNTIME_HOME;
  }

  const forceManaged = payload.force_managed === true;
  const result = dryRun
    ? readAgyRuntime(env).runtime_activation
    : await ensureAgyRuntime(env, { forceManaged });

  return {
    ok: true,
    status: dryRun ? 'preview' : 'executed',
    app_action_execution: {
      surface_kind: 'opl_app_action_execution.v1',
      action_id: agyInstallAction.action_id,
      delegated_surface: agyInstallAction.delegated_surface,
      dry_run: dryRun,
      result,
    },
  };
}

export async function executeAgyImport(
  payload: Record<string, unknown>,
  dryRun: boolean,
) {
  const sourcePath = typeof payload.source_path === 'string' ? payload.source_path.trim() : '';
  const expectedSha256 = typeof payload.expected_sha256 === 'string' && payload.expected_sha256.trim()
    ? payload.expected_sha256.trim()
    : undefined;
  if (!sourcePath || !path.isAbsolute(sourcePath)) {
    throw new DaemonRpcError(-32602, 'INVALID_INPUT', 'Local Antigravity import requires an absolute source_path.');
  }
  if (!dryRun && payload.confirmed !== true) {
    throw new DaemonRpcError(-32602, 'CONFIRMATION_REQUIRED', 'Confirm import of the local Antigravity runtime.');
  }

  const result = dryRun
    ? { source_path: sourcePath, managed_binary_path: managedAgyBinary(process.env) }
    : await importAgyRuntime({ sourcePath, ...(expectedSha256 ? { expectedSha256 } : {}) }, process.env);

  return {
    ok: true,
    status: dryRun ? 'preview' : 'executed',
    app_action_execution: {
      surface_kind: 'opl_app_action_execution.v1',
      action_id: agyImportAction.action_id,
      delegated_surface: agyImportAction.delegated_surface,
      dry_run: dryRun,
      result,
    },
  };
}
