import fs from 'node:fs';
import path from 'node:path';
import { isRecord } from '@opl/core';
import { freeDiskBytes } from '@opl/pack';
import { buildPackageRuntimeEnv, invokePackageEntrypoint } from '../contributions/dispatcher.ts';
import { readAppPackageOperations } from '../contributions/package-operations.ts';
import { DaemonRpcError } from '../errors.ts';
import type { RpcHandler, SocketConnectionState } from '../server/socket-server.ts';
import { setAppPackageEnabled, setAppShortcutPreference } from '../state/app-package-preferences.ts';
import {
  SUPPLEMENTAL_HANDLER_TIMEOUT_MS,
  defaultSupplementalCacheDir,
  readSupplementalProfileReceipt,
  removeAllDaemonSupplementalReceipts,
  removeDaemonSupplementalReceipt,
  writeDaemonSupplementalReceipt,
} from '../state/package-supplemental.ts';
import type { DaemonRuntime } from '../state/runtime.ts';
import { pickBoolean, pickRecord, pickString } from '../utils/normalize.ts';

export async function executeAppPackageAction(
  runtime: DaemonRuntime,
  handlers: ReadonlyMap<string, RpcHandler>,
  actionId: string,
  params: Record<string, unknown>,
  conn: SocketConnectionState,
) {
  const payload = pickRecord(params, 'payload') ?? {};
  const dryRun = pickBoolean(params, 'dry_run', 'dryRun') === true || params.mode === 'preview';
  const background = actionId === 'package_operation_start';
  const operationAction = actionId === 'package_operation_start' ? pickString(payload, 'action_id') : actionId;
  const install = operationAction === 'agent_package_install';
  const update = operationAction === 'agent_package_update';
  const repair = operationAction === 'agent_package_repair';
  const supplementalInstall = actionId === 'package_supplemental_install';
  const supplementalUninstall = actionId === 'package_supplemental_uninstall';
  const confirmationRequired =
    install
    || update
    || repair
    || supplementalInstall
    || supplementalUninstall
    || ['agent_package_uninstall', 'settings_apply_opl_packages'].includes(actionId);

  function requireMutation() {
    if (!conn.clientContext?.trusted_host) {
      throw new DaemonRpcError(-32003, 'TRUSTED_HOST_REQUIRED', 'App changes require a trusted host.');
    }
    if (confirmationRequired && payload.confirmed !== true) {
      throw new DaemonRpcError(-32602, 'CONFIRMATION_REQUIRED', 'Confirm the Package action before execution.');
    }
  }
  function receipt(result: unknown, status = dryRun ? 'preview' : 'executed') {
    const action = { action_id: actionId, dry_run: dryRun, result };
    return {
      ...action,
      dryRun,
      status,
      confirmationRequired,
      authorityBoundary: 'app_bridge_no_domain_authority',
      app_action_execution: action,
    };
  }
  async function callOwner(method: string, args: Record<string, unknown>) {
    const handler = handlers.get(method);
    if (!handler) throw new DaemonRpcError(-32004, 'ACTION_NOT_FOUND', `Pack does not support '${method}'.`);
    return handler(args, conn);
  }

  if (actionId === 'package_operation_status') {
    return receipt(readAppPackageOperations(runtime.packService));
  }
  if (actionId === 'package_operation_cancel') {
    if (!dryRun) requireMutation();
    const operationId = pickString(payload, 'operation_id', 'op_id');
    if (!operationId) throw new DaemonRpcError(-32602, 'INVALID_INPUT', 'operation_id is required.');
    return receipt(dryRun ? { operation_id: operationId } : await callOwner('pack.operation.cancel', { op_id: operationId }));
  }
  if (actionId === 'settings_apply_opl_packages') {
    if (!dryRun) requireMutation();
    const result = await callOwner(dryRun ? 'pack.updatePlan' : 'pack.updateAll', {});
    const failed = isRecord(result) && Array.isArray(result.failures) && result.failures.length > 0;
    return receipt(result, failed ? 'failed' : undefined);
  }
  if (
    !install
    && !update
    && !repair
    && !supplementalInstall
    && !supplementalUninstall
    && (background || !['agent_package_uninstall', 'agent_package_preferences_set', 'package_app_set_enabled'].includes(actionId))
  ) {
    throw new DaemonRpcError(-32004, 'ACTION_NOT_FOUND', `No App action is registered for '${actionId}'.`);
  }

  const packageId = pickString(payload, 'package_id');
  const explicitPackage = pickString(params, 'package_id', 'packageId');
  if (!packageId || (explicitPackage && explicitPackage !== packageId)) {
    throw new DaemonRpcError(-32602, 'INVALID_INPUT', 'A matching payload.package_id is required.');
  }

  if (supplementalInstall || supplementalUninstall) {
    const profileId = pickString(payload, 'profile_id', 'profile');
    if (!profileId) {
      throw new DaemonRpcError(-32602, 'INVALID_INPUT', 'payload.profile_id is required for supplemental package actions.');
    }
    const installed = runtime.packService.inspect(packageId);
    if (!installed) {
      throw new DaemonRpcError(-32004, 'PACKAGE_NOT_FOUND', `Package '${packageId}' is not installed.`);
    }
    const profile = (installed.manifest.distribution?.supplemental_profiles ?? []).find(p => p.id === profileId);
    if (!profile) {
      throw new DaemonRpcError(
        -32004,
        'SUPPLEMENTAL_PROFILE_NOT_FOUND',
        `Package '${packageId}' does not declare supplemental profile '${profileId}'.`,
      );
    }
    if (!profile.handler) {
      throw new DaemonRpcError(
        -32004,
        'SUPPLEMENTAL_HANDLER_UNAVAILABLE',
        `Supplemental profile '${profileId}' of '${packageId}' has no executable handler.`,
      );
    }

    const currentReceipt = readSupplementalProfileReceipt(installed, profileId, runtime.paths.state_dir);
    const cacheDir = defaultSupplementalCacheDir(packageId);
    if (dryRun) {
      if (supplementalInstall) {
        let availableDiskBytes = 0;
        try {
          availableDiskBytes = freeDiskBytes(fs.existsSync(cacheDir) ? cacheDir : installed.install_path);
        } catch {
          availableDiskBytes = 0;
        }
        return receipt({
          package_id: packageId,
          profile_id: profileId,
          version: installed.version,
          already_installed: currentReceipt.installed,
          download_plan: [
            {
              package_id: packageId,
              version: installed.version,
              install_location: cacheDir,
              download_bytes: currentReceipt.installed ? 0 : (profile.approximate_download_bytes ?? null),
              cached_bytes: currentReceipt.installed ? (currentReceipt.installed_bytes ?? profile.approximate_download_bytes ?? 0) : 0,
              available_disk_bytes: availableDiskBytes,
              unpacked_bytes: profile.approximate_unpacked_bytes ?? null,
            },
          ],
        });
      }
      return receipt({
        package_id: packageId,
        profile_id: profileId,
        version: installed.version,
        already_installed: currentReceipt.installed,
        selected_bytes: currentReceipt.installed_bytes ?? profile.approximate_unpacked_bytes ?? profile.approximate_download_bytes ?? 0,
        impact: {
          will_not_change: ['Catalog core package & project media copies'],
        },
      });
    }

    requireMutation();
    const overrideCacheRoot = process.env.OPL_SUPPLEMENTAL_CACHE_ROOT?.trim();
    const requestPayload: Record<string, unknown> = {
      schema_version: 'opl-package-supplemental-request.v1',
      operation: supplementalInstall ? 'install' : 'uninstall',
      package_id: packageId,
      profile_id: profileId,
      version: installed.version,
      state_dir: runtime.paths.state_dir,
      ...(overrideCacheRoot ? { cache_dir: path.resolve(overrideCacheRoot, packageId) } : {}),
      ...(typeof payload.source_root === 'string' && payload.source_root.trim()
        ? { source_root: payload.source_root.trim() }
        : {}),
    };
    const response = await invokePackageEntrypoint(installed.install_path, profile.handler, requestPayload, {
      env: buildPackageRuntimeEnv(runtime.packService, installed),
      timeoutMs: SUPPLEMENTAL_HANDLER_TIMEOUT_MS,
    });
    if (isRecord(response) && response.ok === false) {
      const errObj = isRecord(response.error) ? response.error : undefined;
      const errMsg = typeof errObj?.message === 'string' && errObj.message.trim()
        ? errObj.message.trim()
        : `Package '${packageId}' failed supplemental action for '${profileId}'.`;
      throw new DaemonRpcError(-32000, 'SUPPLEMENTAL_OPERATION_FAILED', errMsg);
    }
    const inner = isRecord(response) && isRecord(response.result)
      ? response.result
      : (isRecord(response) ? response : {});

    if (supplementalInstall) {
      const firstInst = Array.isArray(inner.installations) && isRecord(inner.installations[0])
        ? inner.installations[0]
        : undefined;
      const location = typeof inner.location === 'string' && inner.location.trim()
        ? inner.location.trim()
        : (typeof firstInst?.location === 'string' && firstInst.location.trim() ? firstInst.location.trim() : undefined);
      const installedBytes = typeof inner.installed_bytes === 'number' && inner.installed_bytes > 0
        ? Math.trunc(inner.installed_bytes)
        : (typeof firstInst?.size_bytes === 'number' && firstInst.size_bytes > 0
          ? Math.trunc(firstInst.size_bytes)
          : profile.approximate_download_bytes);
      const fileCount = typeof inner.file_count === 'number' && inner.file_count > 0
        ? Math.trunc(inner.file_count)
        : (typeof firstInst?.file_count === 'number' && firstInst.file_count > 0
          ? Math.trunc(firstInst.file_count)
          : undefined);
      const externalMarker = path.join(cacheDir, `opl-supplemental-${profileId}.json`);
      writeDaemonSupplementalReceipt(runtime.paths.state_dir, {
        package_id: packageId,
        profile_id: profileId,
        version: installed.version,
        ...(location ? { location } : {}),
        ...(installedBytes ? { installed_bytes: installedBytes } : {}),
        ...(fileCount ? { file_count: fileCount } : {}),
        ...(fs.existsSync(externalMarker) ? { marker_path: externalMarker } : {}),
      });
    } else {
      removeDaemonSupplementalReceipt(runtime.paths.state_dir, packageId, profileId);
    }

    runtime.appStateCache.invalidate();
    return receipt(inner);
  }

  if (!dryRun) requireMutation();
  if (install || repair) {
    return receipt(await callOwner('pack.ensure', { package_id: packageId, dry_run: dryRun, background, repair }));
  }
  if (update) {
    const result = await callOwner(dryRun ? 'pack.updatePlan' : 'pack.update', { package_id: packageId, background });
    const failed = isRecord(result) && Array.isArray(result.failures) && result.failures.length > 0;
    return receipt(result, failed ? 'failed' : undefined);
  }
  const installed = runtime.packService.inspect(packageId);
  if (!installed) {
    throw new DaemonRpcError(-32004, 'PACKAGE_NOT_FOUND', `Package '${packageId}' is not installed.`);
  }
  if (actionId === 'package_app_set_enabled' || (actionId === 'agent_package_preferences_set' && !('exposure_action' in payload))) {
    const result = actionId === 'package_app_set_enabled'
      ? setAppPackageEnabled(runtime.db, installed, payload, { dryRun })
      : setAppShortcutPreference(runtime.db, installed, payload, { dryRun });
    if (!dryRun) runtime.appStateCache.invalidate();
    return receipt(result);
  }
  if (installed.origin === 'external') {
    throw new DaemonRpcError(-32004, 'PACKAGE_NOT_MANAGED', `Pack does not manage '${packageId}'.`);
  }
  const uninstall = actionId === 'agent_package_uninstall';
  const exposure = payload.exposure_action;
  if (!uninstall && ((exposure !== 'enable' && exposure !== 'disable') || 'shortcut_id' in payload)) {
    throw new DaemonRpcError(-32602, 'INVALID_INPUT', 'Specify a single Package enable or disable action.');
  }
  if (dryRun) return receipt({ package_id: packageId, ...(uninstall ? {} : { enabled: exposure === 'enable' }) });
  const result = await callOwner(uninstall ? 'pack.uninstall' : 'pack.toggle', {
    package_id: packageId, ...(uninstall ? {} : { enabled: exposure === 'enable' }),
  });
  if (uninstall) {
    removeAllDaemonSupplementalReceipts(runtime.paths.state_dir, packageId);
  }
  return receipt(result);
}
