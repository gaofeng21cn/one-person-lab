import fs from 'node:fs';
import {
  agyRuntimeRoot,
  codexRuntimeRoot,
  ensureAgyRuntime,
  ensureCodexRuntime,
  inspectEngineSlots,
  managedAgyBinary,
  managedCodexBinary,
  observedAgyVersion,
  observedCodexVersion,
  readEnginePreferences,
  resolveAgyBinary,
  resolveCodexBinary,
  writeEnginePreferences,
  type EngineSourceMode,
} from '@opl/runway';
import {
  readLocalAgyGatewayAccessState,
  withGatewayStateDirectory,
} from '@opl/connect';
import { DaemonRpcError } from '../errors.ts';

export const enginePreferencesSetAction = {
  action_id: 'engine_preferences_set',
  owner: 'one-person-lab',
  label: 'Update CLI engine source and auto-update preferences',
  delegated_surface: 'app.engines.setPreferences',
  mutates: 'engine_preferences',
  payload_fields: [],
  confirmation_required: false,
  dry_run_supported: true,
};

export const enginesCheckUpdatesAction = {
  action_id: 'engines_check_updates',
  owner: 'one-person-lab',
  label: 'Check and apply latest Codex / AGY engine updates',
  delegated_surface: 'app.engines.checkUpdates',
  mutates: 'local_engine_slots',
  payload_fields: [],
  confirmation_required: false,
  dry_run_supported: true,
};

export const engineRuntimeActions = [
  enginePreferencesSetAction,
  enginesCheckUpdatesAction,
] as const;

export async function readEnginesStatus(
  stateDir?: string,
  env: NodeJS.ProcessEnv = process.env,
) {
  const effectiveEnv = stateDir ? { ...env, OPL_STATE_DIR: stateDir } : env;
  const preferences = readEnginePreferences(effectiveEnv, stateDir);
  const codexRoot = codexRuntimeRoot(effectiveEnv);
  const agyRoot = agyRuntimeRoot(effectiveEnv);
  const [codexSlots, agySlots] = await Promise.all([
    inspectEngineSlots({ runtimeRoot: codexRoot, engineId: 'codex' }),
    inspectEngineSlots({ runtimeRoot: agyRoot, engineId: 'agy' }),
  ]);

  let codexResolved: ReturnType<typeof resolveCodexBinary> = null;
  try {
    codexResolved = resolveCodexBinary(undefined, effectiveEnv, { stateDir });
  } catch {
    codexResolved = null;
  }

  let agyResolved: ReturnType<typeof resolveAgyBinary> = null;
  try {
    agyResolved = resolveAgyBinary(undefined, effectiveEnv, { stateDir });
  } catch {
    agyResolved = null;
  }

  return {
    schema: 'opl_engines_status.v1',
    preferences,
    codex: {
      selected_path: codexResolved?.path ?? null,
      selected_source: codexResolved?.source ?? null,
      managed_path: managedCodexBinary(effectiveEnv),
      observed_version: codexResolved ? observedCodexVersion(codexResolved.path) : null,
      slots: codexSlots,
    },
    agy: {
      selected_path: agyResolved?.path ?? null,
      selected_source: agyResolved?.source ?? null,
      managed_path: managedAgyBinary(effectiveEnv),
      observed_version: agyResolved ? observedAgyVersion(agyResolved.path) : null,
      slots: agySlots,
    },
  };
}

export function executeEnginePreferencesSet(
  stateDir: string,
  payload: Record<string, unknown>,
  dryRun: boolean,
  env: NodeJS.ProcessEnv = process.env,
) {
  const rawSource = payload.engine_source ?? payload.engineSource;
  const rawAutoUpdate = payload.auto_update_engines ?? payload.autoUpdateEngines;

  if (rawSource !== undefined && rawSource !== 'managed' && rawSource !== 'external') {
    throw new DaemonRpcError(
      -32602,
      'INVALID_INPUT',
      "engine_source must be either 'managed' or 'external'.",
    );
  }
  if (rawAutoUpdate !== undefined && typeof rawAutoUpdate !== 'boolean') {
    throw new DaemonRpcError(
      -32602,
      'INVALID_INPUT',
      'auto_update_engines must be a boolean.',
    );
  }
  if (rawSource === undefined && rawAutoUpdate === undefined) {
    throw new DaemonRpcError(
      -32602,
      'INVALID_INPUT',
      'At least one of engine_source or auto_update_engines must be provided.',
    );
  }

  const current = readEnginePreferences(env, stateDir);
  const preview = {
    schema: 'opl_engine_preferences.v1' as const,
    engine_source: (rawSource as EngineSourceMode | undefined) ?? current.engine_source,
    auto_update_engines: (rawAutoUpdate as boolean | undefined) ?? current.auto_update_engines,
    updated_at: dryRun ? current.updated_at : new Date().toISOString(),
  };

  const saved = dryRun
    ? preview
    : writeEnginePreferences(
        {
          ...(rawSource !== undefined ? { engine_source: rawSource as EngineSourceMode } : {}),
          ...(rawAutoUpdate !== undefined ? { auto_update_engines: rawAutoUpdate } : {}),
        },
        env,
        stateDir,
      );

  return {
    ok: true,
    status: dryRun ? 'preview' as const : 'executed' as const,
    app_action_execution: {
      surface_kind: 'opl_app_action_execution.v1',
      action_id: enginePreferencesSetAction.action_id,
      delegated_surface: enginePreferencesSetAction.delegated_surface,
      dry_run: dryRun,
      result: { preferences: saved },
    },
  };
}

function shouldCheckAgyByDefault(stateDir: string, env: NodeJS.ProcessEnv): boolean {
  const managed = managedAgyBinary(env);
  if (fs.existsSync(managed)) return true;
  try {
    const access = withGatewayStateDirectory(stateDir, () => readLocalAgyGatewayAccessState(env));
    return access.model_access_ready === true;
  } catch {
    return Boolean(env.GEMINI_API_KEY?.trim());
  }
}

export async function runEnginesFastLaneCheck(options: {
  readonly stateDir: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly requestedEngines?: readonly string[];
  readonly includeUninstalledAgy?: boolean;
  readonly fetchImpl?: typeof fetch;
}) {
  const baseEnv = options.env ?? process.env;
  const effectiveEnv: NodeJS.ProcessEnv = { ...baseEnv, OPL_STATE_DIR: options.stateDir };
  const requested = options.requestedEngines?.length
    ? new Set(options.requestedEngines)
    : null;

  const checkCodex = !requested || requested.has('codex');
  const checkAgy = requested
    ? requested.has('agy')
    : (options.includeUninstalledAgy === true || shouldCheckAgyByDefault(options.stateDir, effectiveEnv));

  const tasks: Array<Promise<{ engine: 'codex' | 'agy'; ok: boolean; result?: unknown; error?: string }>> = [];

  if (checkCodex) {
    tasks.push(
      ensureCodexRuntime(effectiveEnv, {
        checkUpdate: true,
        forceManaged: true,
        fetchImpl: options.fetchImpl,
      })
        .then((result) => ({ engine: 'codex' as const, ok: true, result }))
        .catch((err) => ({
          engine: 'codex' as const,
          ok: false,
          error: err instanceof Error ? err.message : String(err),
        })),
    );
  }

  if (checkAgy) {
    tasks.push(
      ensureAgyRuntime(effectiveEnv, {
        checkUpdate: true,
        forceManaged: true,
        fetchImpl: options.fetchImpl,
      })
        .then((result) => ({ engine: 'agy' as const, ok: true, result }))
        .catch((err) => ({
          engine: 'agy' as const,
          ok: false,
          error: err instanceof Error ? err.message : String(err),
        })),
    );
  }

  const outcomes = await Promise.all(tasks);
  const updated = outcomes.some(
    (o) => o.ok && typeof o.result === 'object' && o.result !== null && (o.result as { status?: string }).status === 'installed',
  );
  return {
    checked_at: new Date().toISOString(),
    updated,
    outcomes,
  };
}

export async function executeEnginesCheckUpdates(
  stateDir: string,
  payload: Record<string, unknown>,
  dryRun: boolean,
  env: NodeJS.ProcessEnv = process.env,
) {
  const rawEngines = Array.isArray(payload.engines)
    ? payload.engines.filter((e): e is string => typeof e === 'string' && (e === 'codex' || e === 'agy'))
    : undefined;

  if (dryRun) {
    const status = await readEnginesStatus(stateDir, env);
    return {
      ok: true,
      status: 'preview' as const,
      app_action_execution: {
        surface_kind: 'opl_app_action_execution.v1',
        action_id: enginesCheckUpdatesAction.action_id,
        delegated_surface: enginesCheckUpdatesAction.delegated_surface,
        dry_run: true,
        result: status,
      },
    };
  }

  const report = await runEnginesFastLaneCheck({
    stateDir,
    env,
    requestedEngines: rawEngines,
    includeUninstalledAgy: payload.include_uninstalled === true,
  });

  return {
    ok: true,
    status: 'executed' as const,
    app_action_execution: {
      surface_kind: 'opl_app_action_execution.v1',
      action_id: enginesCheckUpdatesAction.action_id,
      delegated_surface: enginesCheckUpdatesAction.delegated_surface,
      dry_run: false,
      result: report,
    },
  };
}
