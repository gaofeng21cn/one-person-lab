import fs from 'node:fs';
import path from 'node:path';
import {
  acquireAdvisoryLock,
  createClientContext,
  ensureStateDir,
  EventBus,
  newId,
  nowIso,
  openSqliteStore,
  resolveStatePaths,
  txImmediate,
  type AdvisoryLockHandle,
  type ClientContext,
  type SqliteDb,
  type StatePaths,
} from '@opl/core';
import {
  createConnectService,
  ensureConnectSchema,
  gatewayStorePaths,
  readOplGatewayAccount,
  refreshOplGatewayAccount,
  resolveCapabilityTitle,
  withGatewayStateDirectory,
  type ConnectService,
  type ConnectionProvider,
  type ConsumerBindTokenAuthority,
} from '@opl/connect';
import { LedgerStore, verifyTaskLineage } from '@opl/ledger';
import {
  createPackService,
  readOfficialPackageCatalog,
  officialPackageSelectedVersion,
  createProcessCodexRunner,
  initializePrivatePackageSourceStore,
  PackError,
  prunePackStateArtifacts,
  readAgentStageManifest,
  readPackageManifestFromDir,
  resolveCodexPluginName,
  resolveConfiguredCodexHome,
  selectAgentExecutionTrack,
  type AgentStageDescriptor,
  type CodexSyncProjectionResult,
  type InstalledPackageRecord,
  type ModuleOrCommandEntrypoint,
  type OplPackageManifestV2,
  type PackService,
  type SelectedAgentTrackResult,
} from '@opl/pack';
import {
  AntigravityExecutorAdapter,
  CodexExecutorAdapter,
  codexStartupReady,
  ExecutorRegistry,
  readEnginePreferences,
  RunwayError,
  RunwayRuntime,
  ScheduleRunner,
  SqliteRunwayStore,
  ensureRunwaySchema,
  waitForAgyVersionProbe,
  type ExecuteStageOptions,
  type SandboxMode,
} from '@opl/runway';
import { runEnginesFastLaneCheck } from '../rpc/engine-runtime-actions.ts';
import {
  createWorkspaceService,
  ensureWorkspaceSchema,
  type WorkspaceService,
} from '@opl/workspace';
import { ContributionDispatcher } from '../contributions/dispatcher.ts';
import { DaemonRpcError } from '../errors.ts';
import { createDaemonOfficialPackageResolver, readCachedCloudPackageOverlay, readCloudSoftwareSourceSnapshot } from '../rpc/cloud-software-source.ts';
import { runCliEntrypoint, runEsmEntrypoint, runModuleOrCommandEntrypoint } from '../utils/subprocess-esm.ts';
import { disposeWarmContributionPools } from '../utils/warm-contribution-pool.ts';
import { AppStateCache } from './app-state-cache.ts';
import { initializeAppPackagePreferences, isAppPackageEnabled } from './app-package-preferences.ts';
import { initializeWorkspaceRoot } from './workspace-root.ts';

export interface DaemonRuntimeOptions {
  readonly stateDir?: string;
  readonly version?: string;
  readonly onEvent?: (method: string, params: Record<string, unknown>) => void;
}

export interface DiscoveredCliExtension {
  readonly package_id: string;
  readonly namespace: string;
  readonly install_path: string;
  readonly entrypoint: ModuleOrCommandEntrypoint;
}

function readPackageVersion(): string {
  try {
    const pkgPath = path.resolve(import.meta.dirname, '../../package.json');
    const raw = JSON.parse(fs.readFileSync(pkgPath, 'utf8')) as { version?: string };
    return typeof raw.version === 'string' && raw.version.trim() ? raw.version.trim() : '2.0.0';
  } catch {
    return '2.0.0';
  }
}

function resolveMarketplaceRoot(paths: StatePaths): string {
  const override = process.env.OPL_CODEX_MARKETPLACE_DIR?.trim();
  if (override) return path.resolve(override);
  const oplHome = process.env.OPL_HOME?.trim();
  if (oplHome) return path.join(path.resolve(oplHome), 'carriers', 'codex-marketplace');
  if (process.platform === 'darwin') {
    const macOplHome = path.join(paths.home_dir, 'Library', 'Application Support', 'OPL', 'opl');
    if (fs.existsSync(macOplHome)) {
      return path.join(macOplHome, 'carriers', 'codex-marketplace');
    }
  }
  return path.join(paths.home_dir, '.opl', 'carriers', 'codex-marketplace');
}

export class DaemonRuntime {
  readonly paths: StatePaths;
  readonly version: string;
  readonly startedAt: string;
  readonly marketplaceRoot: string;
  readonly db: SqliteDb;
  readonly lock: AdvisoryLockHandle;
  readonly eventBus: EventBus<Record<string, Record<string, unknown>>>;
  readonly ledgerStore: LedgerStore;
  readonly packService: PackService;
  readonly connectService: ConnectService;
  readonly workspaceService: WorkspaceService;
  readonly runwayStore: SqliteRunwayStore;
  readonly executorRegistry: ExecutorRegistry;
  readonly runwayRuntime: RunwayRuntime;
  readonly scheduleRunner: ScheduleRunner;
  readonly appStateCache: AppStateCache;
  readonly contributionDispatcher: ContributionDispatcher;
  readonly #daemonSessionId = newId('opld_sess');
  readonly #onEvent?: (method: string, params: Record<string, unknown>) => void;
  readonly #registeredProviderTypes = new Set<string>();
  readonly #backgroundStagePromises = new Set<Promise<void>>();
  readonly #activeTaskLoops = new Map<string, Promise<void>>();
  readonly #pendingTaskLoops = new Set<string>();
  readonly #launchingTaskStages = new Map<string, { readonly stageRunId: string; readonly promise: Promise<void> }>();
  readonly #discoveryAbort = new AbortController();
  #initialPackageDiscovery: Promise<void> = Promise.resolve();
  #engineUpdateBootTimer: NodeJS.Timeout | null = null;
  #engineUpdateIntervalTimer: NodeJS.Timeout | null = null;
  #initializedAsync = false;
  #closed = false;

  private constructor(options: {
    readonly paths: StatePaths;
    readonly version: string;
    readonly startedAt: string;
    readonly marketplaceRoot: string;
    readonly db: SqliteDb;
    readonly lock: AdvisoryLockHandle;
    readonly onEvent?: (method: string, params: Record<string, unknown>) => void;
  }) {
    this.paths = options.paths;
    this.version = options.version;
    this.startedAt = options.startedAt;
    this.marketplaceRoot = options.marketplaceRoot;
    this.db = options.db;
    this.lock = options.lock;
    this.#onEvent = options.onEvent;
    this.eventBus = new EventBus();

    const emitPush = (method: string, params: Record<string, unknown>) => {
      this.#onEvent?.(method, params);
    };

    this.ledgerStore = new LedgerStore(this.db, {
      onAppended: (entries) => {
        this.appStateCache?.invalidate();
        for (const entry of entries) {
          emitPush('event.ledger.appended', {
            task_id: entry.task_id,
            stage_run_id: entry.stage_run_id,
            attempt_id: entry.attempt_id,
            entry_id: entry.entry_id,
            entry_kind: entry.entry_kind,
            owner_id: entry.owner_id,
            entry,
          });
        }
      },
    });

    // Omit codexRunner on PackService so link/install/update/uninstall/toggle perform
    // deterministic filesystem projection without invoking external `codex plugin add`.
    const officialUpdateSource = {
      resolveOfficialUpdate: (id: string, operation: Parameters<ReturnType<typeof createDaemonOfficialPackageResolver>>[1]) => createDaemonOfficialPackageResolver({
        db: this.db,
        cacheRoot: path.join(this.paths.state_dir, 'cache', 'downloads'),
        stateDir: this.paths.state_dir,
      })(id, operation),
      resolveOfficialUpdateVersion: async (id: string) => {
        const catalog = await readOfficialPackageCatalog({ db: this.db });
        const entry = catalog.get(id);
        if (entry) return officialPackageSelectedVersion(entry);
        return readCachedCloudPackageOverlay(this.db, this.paths.state_dir)?.packages.get(id)?.selected_version ?? null;
      },
    };
    this.packService = createPackService({
      ...officialUpdateSource,
      probeCliExtensions: (root, manifest) => this.probeCliExtensions(root, manifest),
      db: this.db,
      stateDir: this.paths.state_dir,
      marketplaceRoot: this.marketplaceRoot,
      skipMigrations: true,
    });

    this.connectService = createConnectService({
      db: this.db,
      stateDir: this.paths.state_dir,
      skipMigrations: true,
      verifyRuntimeDigest: (snap) => this.packService.verifyRuntimeDigest(snap),
    });

    const emitLedgerEntries = (entries: readonly unknown[]) => {
      for (const entry of entries) {
        const rec = entry as Record<string, unknown>;
        emitPush('event.ledger.appended', {
          task_id: rec.task_id,
          stage_run_id: rec.stage_run_id,
          attempt_id: rec.attempt_id,
          entry_id: rec.entry_id,
          entry_kind: rec.entry_kind,
          owner_id: rec.owner_id,
          entry: rec,
        });
      }
    };

    this.workspaceService = createWorkspaceService({
      db: this.db,
      stateDir: this.paths.state_dir,
      onMutate: () => {
        this.appStateCache.invalidate();
      },
      onLedgerAppended: emitLedgerEntries,
    });

    this.runwayStore = new SqliteRunwayStore({
      db: this.db,
      onMutate: () => {
        this.appStateCache?.invalidate();
        this.scheduleRunner?.wake();
      },
      onRunwayChanged: (ev) => {
        emitPush('event.runway.changed', { ...ev });
      },
      onLedgerAppended: emitLedgerEntries,
    });

    this.executorRegistry = new ExecutorRegistry();
    this.executorRegistry.register(new CodexExecutorAdapter());
    this.executorRegistry.register(
      new AntigravityExecutorAdapter({
        spoolDir: path.join(this.paths.state_dir, 'runway', 'spools'),
      }),
    );

    this.runwayRuntime = new RunwayRuntime({
      db: this.db,
      store: this.runwayStore,
      registry: this.executorRegistry,
      workspaceService: this.workspaceService,
      packStore: this.packService.store,
      bindTokenAuthority: this.connectService as unknown as ConsumerBindTokenAuthority,
      trustedHostClientContext: createClientContext({
        session_id: this.#daemonSessionId,
        client_kind: 'opl_app',
      }),
      daemonSessionId: this.#daemonSessionId,
      preSnapshotDir: path.join(this.paths.state_dir, 'runway', 'pre-snapshots'),
      attemptArtifactDir: this.attemptArtifactDir(),
      onRunwayChanged: (ev) => {
        emitPush('event.runway.changed', { ...ev });
      },
    });

    this.scheduleRunner = new ScheduleRunner({
      store: this.runwayStore,
      onCancelTask: async (taskId, reason) => {
        await this.runwayRuntime.interruptTask(taskId, reason);
      },
      onTaskLaunched: (taskId) => {
        this.launchNextStageInBackground(taskId);
      },
    });

    initializeAppPackagePreferences(this.db, this.paths.state_dir);
    this.appStateCache = new AppStateCache({
      db: this.db,
      packService: this.packService,
      connectService: this.connectService,
      workspaceService: this.workspaceService,
      scheduleRunner: this.scheduleRunner,
      version: this.version,
      onCatalogChanged: () => emitPush('event.pack.catalog.changed', {}),
    });

    this.contributionDispatcher = new ContributionDispatcher({
      appStateCache: this.appStateCache,
      isAppPackageEnabled: (packageId: string) => isAppPackageEnabled(this.db, packageId),
      packService: this.packService,
      connectService: this.connectService,
      workspaceService: this.workspaceService,
    });

    this.packService.eventBus.on('event.pack.progress', (ev) => {
      this.appStateCache.invalidate();
      emitPush('event.pack.progress', { ...ev });
    });

    this.connectService.eventBus.on('event.connect.changed', (ev) => {
      this.appStateCache.invalidate();
      emitPush('event.connect.changed', { ...ev });
    });

    codexStartupReady();
    this.packService.reconcileOperations();
    this.syncDeclaredProviders();
  }

  static start(options: DaemonRuntimeOptions = {}): DaemonRuntime {
    const paths = ensureStateDir(resolveStatePaths({ stateDir: options.stateDir }));
    fs.mkdirSync(path.join(paths.state_dir, 'logs'), { recursive: true });
    const lock = acquireAdvisoryLock(paths.lock_file, {
      ownerId: 'opld',
      preserveLiveHolder: true,
      timeoutMs: 0,
      mode: 0o600,
    });

    let db: SqliteDb | null = null;
    try {
      db = openSqliteStore(paths.db_file);
      ensureConnectSchema(db);
      ensureWorkspaceSchema(db);
      ensureRunwaySchema(db);
      initializePrivatePackageSourceStore(db, paths);
      initializeWorkspaceRoot(db, paths.state_dir);
      try {
        prunePackStateArtifacts({
          stateDir: paths.state_dir,
          env: process.env,
          skipCodexHomeTmp: Boolean(process.env.NODE_TEST_CONTEXT && !process.env.CODEX_HOME?.trim()),
        });
      } catch {
        // Best-effort state hygiene must never block daemon startup.
      }
      return new DaemonRuntime({
        paths,
        version: options.version ?? readPackageVersion(),
        startedAt: nowIso(),
        marketplaceRoot: resolveMarketplaceRoot(paths),
        db,
        lock,
        onEvent: options.onEvent,
      });
    } catch (error) {
      try {
        db?.close();
      } catch {
        // ignore close error on failed boot
      }
      lock.release();
      throw error;
    }
  }

  async initializeAsync(): Promise<void> {
    if (this.#initializedAsync || this.#closed) return;
    this.#initializedAsync = true;
    try {
      const reconciled = await this.packService.reconcileDevLinks({
        catalogRepositories: this.appStateCache.catalogRepositories,
      });
      if (reconciled.relinked.length || reconciled.unlinked.length || reconciled.refreshed.length) {
        this.appStateCache.invalidate();
        this.#onEvent?.('event.pack.catalog.changed', { reason: 'dev_link_reconciled' });
      }
    } catch {
      // Fail-open: dev_link reconciliation must never block daemon startup.
    }
    const carrierHomes = [resolveConfiguredCodexHome(), path.join(this.paths.state_dir, 'internal-package-carrier')];
    if (carrierHomes.some((home) => fs.existsSync(path.join(home, 'config.toml')))) {
      // Socket startup and unrelated RPCs may proceed while the native carrier answers.
      this.#initialPackageDiscovery = this.packService
        .refreshExternalCodexPackages(createProcessCodexRunner({ timeoutMs: 12_000, readbackSignal: this.#discoveryAbort.signal }))
        .then(() => { this.appStateCache.invalidate(); })
        .catch(() => {
          // Keep the last inventory. An explicit pack sync can retry and report the carrier error.
        });
    }
    const hasPendingRunwayWork =
      this.runwayStore.listRunningAttemptsWithContext().length > 0
      || this.runwayStore.listOrphanedRunningStages().length > 0;
    if (hasPendingRunwayWork) {
      await this.runwayRuntime.reconcile();
    }
    this.runwayRuntime.start();
    this.scheduleRunner.start();
    this.#startEngineAutoUpdateLoop();
  }

  async #reconcileGatewayAccountIfNeeded(isBoot: boolean): Promise<void> {
    if (this.#closed || process.env.NODE_TEST_CONTEXT) return;
    try {
      const account = withGatewayStateDirectory(this.paths.state_dir, readOplGatewayAccount);
      if (account.connection_mode !== 'account' || account.status !== 'connected') return;
      const gwPaths = withGatewayStateDirectory(this.paths.state_dir, gatewayStorePaths);
      const hasGeminiCreds = fs.existsSync(gwPaths.gateway_gemini_credentials_file);
      const staleAfterMs = account.freshness.stale_after ? Date.parse(account.freshness.stale_after) : NaN;
      const expiringBeforeNextTick = Number.isFinite(staleAfterMs)
        && staleAfterMs <= Date.now() + 6.5 * 60 * 60_000;
      if (!account.freshness.stale && !expiringBeforeNextTick && (!isBoot || hasGeminiCreds)) return;
      await withGatewayStateDirectory(this.paths.state_dir, refreshOplGatewayAccount);
      if (!this.#closed) {
        this.appStateCache.invalidate();
        this.#onEvent?.('event.connect.changed', {
          reason: isBoot ? 'gateway_boot_reconciled' : 'gateway_periodic_reconciled',
        });
      }
    } catch {
      // Strictly fail-open: offline or transient Gateway errors must never disrupt local daemon maintenance.
    }
  }

  #startEngineAutoUpdateLoop(): void {
    if (this.#closed || process.env.NODE_TEST_CONTEXT) return;
    const runCheck = async (isBoot = false) => {
      if (this.#closed) return;
      await this.#reconcileGatewayAccountIfNeeded(isBoot);
      if (this.#closed) return;
      const prefs = readEnginePreferences(process.env, this.paths.state_dir);
      if (prefs.engine_source !== 'managed' || !prefs.auto_update_engines) return;
      try {
        const res = await runEnginesFastLaneCheck({ stateDir: this.paths.state_dir });
        if (res.updated && !this.#closed) {
          this.appStateCache.invalidate();
          this.#onEvent?.('event.engines.updated', { checked_at: res.checked_at });
        }
      } catch {
        // Fail-open when offline or mirror/upstream is temporarily unreachable.
      }
    };
    this.#engineUpdateBootTimer = setTimeout(() => { void runCheck(true); }, 8_000);
    this.#engineUpdateBootTimer.unref?.();
    this.#engineUpdateIntervalTimer = setInterval(() => { void runCheck(false); }, 6 * 60 * 60_000);
    this.#engineUpdateIntervalTimer.unref?.();
  }

  waitForInitialPackageDiscovery(): Promise<void> {
    return this.#initialPackageDiscovery;
  }

  resolveAgentFromGoalShortcut(goalPrompt?: string | null): string | undefined {
    const trimmed = goalPrompt?.trim();
    if (!trimmed) return undefined;
    const qualifiedMatch = trimmed.match(
      /^\$?([a-z0-9][a-z0-9._-]{0,63}):([a-z0-9][a-z0-9._-]{0,127})(?:$|\s+|[:：])/i,
    );
    if (qualifiedMatch) {
      const pkgId = qualifiedMatch[1]!.toLowerCase();
      const scId = qualifiedMatch[2]!.toLowerCase();
      const pkg = this.packService.inspect(pkgId);
      if (pkg && pkg.enabled) {
        const sc = (pkg.manifest.identity.home_shortcuts ?? []).find((item) => item.id.toLowerCase() === scId);
        if (sc && (!sc.target || sc.target.kind === 'agent')) {
          const targetId = sc.target?.ref?.trim() || pkg.package_id;
          const targetPkg = this.packService.inspect(targetId);
          if (targetPkg && targetPkg.enabled && targetPkg.manifest.identity.intent === 'agent') {
            return targetPkg.package_id;
          }
        }
      }
    }
    const prefixMatch = trimmed.match(/^\$?([a-z0-9][a-z0-9._-]{0,127})(?:$|\s*[:：]\s*)/i);
    if (!prefixMatch) return undefined;
    const shortcutId = prefixMatch[1]!.toLowerCase();
    const matchedAgentIds = new Set<string>();
    for (const pkg of this.packService.list({ enabledOnly: true })) {
      for (const sc of pkg.manifest.identity.home_shortcuts ?? []) {
        if (sc.id.toLowerCase() !== shortcutId) continue;
        if (sc.target && sc.target.kind !== 'agent') continue;
        const candidateId = sc.target?.ref?.trim() || pkg.package_id;
        const targetPkg = this.packService.inspect(candidateId);
        if (targetPkg && targetPkg.enabled && targetPkg.manifest.identity.intent === 'agent') {
          matchedAgentIds.add(targetPkg.package_id);
        }
      }
    }
    return matchedAgentIds.size === 1 ? [...matchedAgentIds][0] : undefined;
  }

  resolveAgentTrackSelection(
    agentId?: string | null,
    options?: {
      readonly requestedTrack?: string | null;
      readonly title?: string | null;
      readonly goalPrompt?: string | null;
    },
  ): SelectedAgentTrackResult {
    if (!agentId) {
      if (options?.requestedTrack?.trim()) {
        throw new DaemonRpcError(-32602, 'INVALID_INPUT', 'execution track requires an agent_id.');
      }
      return { track_id: null, selection_source: 'default_full', stages: [] };
    }
    const pkg = this.packService.inspect(agentId);
    const stagesRef = pkg?.manifest.provides?.agent?.stages_ref;
    if (!pkg || !stagesRef) {
      if (options?.requestedTrack?.trim()) {
        throw new DaemonRpcError(
          -32602,
          'INVALID_INPUT',
          `Agent '${agentId}' is not installed or declares no stages_ref (requested track '${options.requestedTrack.trim()}').`,
        );
      }
      return { track_id: null, selection_source: 'default_full', stages: [] };
    }
    const manifest = readAgentStageManifest(pkg.install_path, stagesRef, {
      allowSymlinks: pkg.install_mode === 'dev_link',
    });
    if (!manifest.ok) {
      if (options?.requestedTrack?.trim()) {
        throw new DaemonRpcError(
          -32602,
          'INVALID_INPUT',
          `Agent '${agentId}' stage manifest could not be loaded (${manifest.reason}).`,
        );
      }
      return { track_id: null, selection_source: 'default_full', stages: [] };
    }
    try {
      return selectAgentExecutionTrack({
        agentId,
        stages: manifest.stages,
        executionTracks: manifest.execution_tracks,
        requestedTrack: options?.requestedTrack,
        title: options?.title,
        goalPrompt: options?.goalPrompt,
      });
    } catch (error) {
      if (error instanceof PackError && error.code === 'INVALID_INPUT') {
        throw new DaemonRpcError(-32602, 'INVALID_INPUT', error.message, error.details);
      }
      throw error;
    }
  }

  resolveAgentStages(
    agentId?: string | null,
    options?: {
      readonly requestedTrack?: string | null;
      readonly title?: string | null;
      readonly goalPrompt?: string | null;
    },
  ): Array<AgentStageDescriptor> {
    return [...this.resolveAgentTrackSelection(agentId, options).stages];
  }

  prepareDynamicStageForStart(input: {
    readonly task_id: string;
    readonly stage_id: string;
    readonly executor_id?: string;
    readonly model_id?: string | null;
  }): string {
    const bundle = this.runwayRuntime.getTask(input.task_id);
    const existing = bundle.stage_runs.find((sr) => sr.stage_id === input.stage_id);
    if (existing) {
      return existing.stage_run_id;
    }
    const ts = nowIso();
    return txImmediate(this.db, () => {
      const stages = this.runwayStore.listStageRuns(input.task_id);
      const placeholder =
        stages.length === 1
        && stages[0]!.stage_id === 'stage_1'
        && stages[0]!.status === 'queued'
        && !bundle.attempts.some((a) => a.stage_run_id === stages[0]!.stage_run_id)
          ? stages[0]!
          : null;
      if (placeholder) {
        this.db
          .prepare(
            'UPDATE stage_runs SET stage_id = ?, executor_id = COALESCE(?, executor_id), model_id = COALESCE(?, model_id), revision = revision + 1, updated_at = ? WHERE stage_run_id = ?',
          )
          .run(
            input.stage_id,
            input.executor_id ?? null,
            input.model_id ?? null,
            ts,
            placeholder.stage_run_id,
          );
        return placeholder.stage_run_id;
      }
      const maxSeq = stages.reduce((max, sr) => Math.max(max, sr.seq_no), 0);
      const stageRunId = newId('sr');
      this.db
        .prepare(
          'INSERT INTO stage_runs (stage_run_id, task_id, stage_id, seq_no, status, executor_id, model_id, human_gate_json, revision, started_at, finished_at, updated_at) VALUES (?, ?, ?, ?, \'queued\', ?, ?, NULL, 1, NULL, NULL, ?)',
        )
        .run(
          stageRunId,
          input.task_id,
          input.stage_id,
          maxSeq + 1,
          input.executor_id ?? 'codex',
          input.model_id ?? null,
          ts,
        );
      return stageRunId;
    });
  }

  requeueStageForResume(stageRunId: string): void {
    const ts = nowIso();
    txImmediate(this.db, () => {
      const sr = this.db
        .prepare('SELECT stage_run_id, task_id, stage_id, seq_no, status FROM stage_runs WHERE stage_run_id = ?')
        .get(stageRunId) as {
          stage_run_id: string;
          task_id: string;
          stage_id: string;
          seq_no: number;
          status: string;
        } | undefined;
      if (!sr) {
        throw new RunwayError('STAGE_RUN_NOT_FOUND', `StageRun '${stageRunId}' not found.`, {
          stage_run_id: stageRunId,
        });
      }
      if (sr.status === 'running' || sr.status === 'queued' || sr.status === 'cancelled') {
        throw new RunwayError(
          'INVALID_STAGE_STATE',
          `StageRun '${stageRunId}' cannot be requeued for resume from status '${sr.status}'.`,
          { stage_run_id: stageRunId, status: sr.status },
        );
      }
      const task = this.db
        .prepare('SELECT task_id, status FROM tasks WHERE task_id = ?')
        .get(sr.task_id) as { task_id: string; status: string } | undefined;
      if (!task) {
        throw new RunwayError('TASK_NOT_FOUND', `Task '${sr.task_id}' not found.`, {
          task_id: sr.task_id,
        });
      }
      if (task.status === 'cancelled') {
        throw new RunwayError(
          'INVALID_TASK_STATE',
          `Task '${sr.task_id}' is cancelled and cannot requeue stages.`,
          { task_id: sr.task_id, status: task.status },
        );
      }
      const runningSibling = this.db
        .prepare("SELECT stage_run_id FROM stage_runs WHERE task_id = ? AND status = 'running' LIMIT 1")
        .get(sr.task_id) as { stage_run_id: string } | undefined;
      if (runningSibling) {
        throw new RunwayError(
          'INVALID_STAGE_STATE',
          `Task '${sr.task_id}' has actively running stage '${runningSibling.stage_run_id}'; cannot requeue '${stageRunId}'.`,
          { task_id: sr.task_id, blocking_stage_run_id: runningSibling.stage_run_id },
        );
      }

      // Requeue the target stage and atomically cascade-reset all downstream dependent stages/attempts.
      this.db
        .prepare(
          "UPDATE stage_runs SET status = 'queued', human_gate_json = NULL, finished_at = NULL, revision = revision + 1, updated_at = ? WHERE stage_run_id = ?",
        )
        .run(ts, stageRunId);
      this.db
        .prepare(
          "UPDATE attempts SET status = 'interrupted', finished_at = COALESCE(finished_at, ?), error_json = ? WHERE status IN ('running', 'succeeded') AND stage_run_id IN (SELECT stage_run_id FROM stage_runs WHERE task_id = ? AND seq_no > ?)",
        )
        .run(
          ts,
          JSON.stringify({ code: 'superseded_by_upstream_requeue', upstream_stage_run_id: stageRunId }),
          sr.task_id,
          sr.seq_no,
        );
      this.db
        .prepare(
          "UPDATE stage_runs SET status = 'queued', human_gate_json = NULL, started_at = NULL, finished_at = NULL, revision = revision + 1, updated_at = ? WHERE task_id = ? AND seq_no > ? AND status != 'queued'",
        )
        .run(ts, sr.task_id, sr.seq_no);
      if (task.status === 'completed' || task.status === 'failed') {
        this.db
          .prepare("UPDATE tasks SET status = 'active', revision = revision + 1, updated_at = ? WHERE task_id = ?")
          .run(ts, sr.task_id);
      }
    });
    this.appStateCache?.invalidate();
  }

  hasActiveTaskLoop(taskId: string): boolean {
    return this.#activeTaskLoops.has(taskId);
  }

  getLaunchingTaskStage(taskId: string): string | null {
    return this.#launchingTaskStages.get(taskId)?.stageRunId ?? null;
  }

  async runStageExecutionTracked<T>(
    taskId: string,
    stageRunId: string,
    fn: () => Promise<T>,
  ): Promise<T> {
    let release!: () => void;
    const barrier = new Promise<void>((resolve) => {
      release = resolve;
    });
    this.#launchingTaskStages.set(taskId, { stageRunId, promise: barrier });
    try {
      return await fn();
    } finally {
      const current = this.#launchingTaskStages.get(taskId);
      if (current?.promise === barrier) {
        this.#launchingTaskStages.delete(taskId);
      }
      release();
    }
  }

  launchStageInBackground(
    stageRunId: string,
    options: ExecuteStageOptions = {},
    taskId?: string,
  ): Promise<void> {
    let resolvedTaskId = taskId;
    if (!resolvedTaskId) {
      try {
        resolvedTaskId = this.runwayStore.getStageRun(stageRunId).task_id;
      } catch {
        resolvedTaskId = undefined;
      }
    }
    const execPromise = resolvedTaskId
      ? this.runStageExecutionTracked(resolvedTaskId, stageRunId, () =>
          this.runwayRuntime.executeStage(stageRunId, options),
        )
      : this.runwayRuntime.executeStage(stageRunId, options);
    const p = execPromise
      .then(() => undefined)
      .catch(() => {
        // Stage failures / shutdown detaches are recorded in SQLite & emitted via event.runway.changed
      })
      .finally(() => {
        this.#backgroundStagePromises.delete(p);
      });
    this.#backgroundStagePromises.add(p);
    return p;
  }

  launchNextStageInBackground(taskId: string, options: ExecuteStageOptions = {}): Promise<void> {
    const existing = this.#activeTaskLoops.get(taskId);
    if (existing) {
      this.#pendingTaskLoops.add(taskId);
      return existing;
    }

    const p = (async () => {
      try {
        await Promise.resolve();
        while (!this.#closed) {
          this.#pendingTaskLoops.delete(taskId);
          const bundle = this.runwayRuntime.getTask(taskId);
          if (bundle.task.status === 'active') {
            const inFlight = this.#launchingTaskStages.get(taskId);
            if (inFlight) {
              await inFlight.promise;
              continue;
            }
            const descriptorMap = new Map<string, AgentStageDescriptor>();
            for (const st of this.resolveAgentStages(bundle.task.agent_id)) {
              descriptorMap.set(st.stage_id, st);
            }
            const next = this.runwayStore.claimNextQueuedStage(taskId);
            if (next) {
              const stageDesc = descriptorMap.get(next.stage_id);
              const stageRole = options.role ?? stageDesc?.role;
              const stageSandboxMode: SandboxMode | undefined = options.sandbox_mode ?? stageDesc?.sandbox_mode;
              const stageReviewWriteDomain =
                options.review_write_domain !== undefined
                  ? options.review_write_domain
                  : stageDesc?.review_write_domain;
              const res = await this.runwayRuntime.executeStage(next.stage_run_id, {
                ...options,
                ...(stageRole ? { role: stageRole } : {}),
                ...(stageSandboxMode ? { sandbox_mode: stageSandboxMode } : {}),
                ...(stageReviewWriteDomain !== undefined ? { review_write_domain: stageReviewWriteDomain } : {}),
              });
              if (
                res.stage_run.status === 'completed'
                || (res.task.status === 'active' && res.stage_run.status === 'queued')
              ) {
                continue;
              }
            }
          }
          if (!this.#pendingTaskLoops.delete(taskId)) {
            break;
          }
        }
      } finally {
        this.#activeTaskLoops.delete(taskId);
        this.#pendingTaskLoops.delete(taskId);
      }
    })()
      .catch(() => {
        // Stage failures / shutdown detaches are recorded in SQLite & emitted via event.runway.changed
      })
      .finally(() => {
        this.#backgroundStagePromises.delete(p);
      });
    this.#activeTaskLoops.set(taskId, p);
    this.#backgroundStagePromises.add(p);
    return p;
  }

  syncDeclaredProviders(): void {
    const cloudCaps = [
      {
        capability_id: 'cloud.status',
        title: { 'zh-CN': '读取 OPL Cloud 状态', 'en-US': 'Read OPL Cloud status' },
        risk: 'read' as const,
      },
      {
        capability_id: 'catalog.entitlements.read',
        title: { 'zh-CN': '读取云端软件目录授权', 'en-US': 'Read cloud catalog entitlements' },
        risk: 'read' as const,
      },
    ];
    this.connectService.registerProvider({
      provider_type: 'opl.cloud',
      listCapabilities: () =>
        cloudCaps.map((cap) => ({
          capability_id: cap.capability_id,
          title: resolveCapabilityTitle(cap.title, cap.capability_id),
          risk: cap.risk,
        })),
      healthCheck: () => {
        const snap = readCloudSoftwareSourceSnapshot(this.db, this.paths.state_dir);
        return snap.status !== 'expired';
      },
      invoke: async (invokeInput) => {
        const snap = readCloudSoftwareSourceSnapshot(this.db, this.paths.state_dir);
        const gw = withGatewayStateDirectory(this.paths.state_dir, readOplGatewayAccount);
        if (invokeInput.capability_id === 'cloud.status' || invokeInput.capability_id === 'catalog.entitlements.read') {
          return {
            ok: true,
            provider_type: 'opl.cloud',
            capability_id: invokeInput.capability_id,
            cloud_source: {
              source_id: 'opl-cloud:default',
              connected: snap.connected,
              status: snap.status,
              checked_at: snap.checkedAt,
              verification_reason: snap.verificationReason,
              entitled_count: snap.entitledCount,
            },
            gateway_connection_mode: gw.connection_mode,
            gateway_status: gw.status,
          };
        }
        throw new DaemonRpcError(
          -32601,
          'CAPABILITY_NOT_SUPPORTED',
          `Capability '${invokeInput.capability_id}' is not supported by 'opl.cloud'.`,
        );
      },
    });
    this.#registeredProviderTypes.add('opl.cloud');

    const enabledPackages = this.packService.list({ enabledOnly: true });
    for (const pkg of enabledPackages) {
      const providers = pkg.manifest.provides?.connection_providers ?? [];
      for (const decl of providers) {
        const pkgId = pkg.package_id;
        const providerType = decl.provider_type;
        const provider: ConnectionProvider = {
          provider_type: providerType,
          listCapabilities: () =>
            decl.capabilities.map((cap) => ({
              capability_id: cap.id,
              title: resolveCapabilityTitle(cap.title, cap.id),
              risk: cap.risk,
            })),
          healthCheck: () => {
            const current = this.packService.inspect(pkgId);
            return Boolean(current && current.enabled);
          },
          invoke: async (invokeInput) => {
            const current = this.packService.inspect(pkgId);
            if (!current || !current.enabled) {
              throw new DaemonRpcError(
                -32003,
                'PROVIDER_UNAVAILABLE',
                `Provider package '${pkgId}' is not installed or enabled.`,
              );
            }
            const currentDecl = current.manifest.provides?.connection_providers?.find(
              (p) => p.provider_type === providerType,
            );
            if (!currentDecl) {
              throw new DaemonRpcError(
                -32004,
                'PROVIDER_UNAVAILABLE',
                `Provider '${providerType}' is no longer declared by '${pkgId}'.`,
              );
            }
            return runModuleOrCommandEntrypoint(current.install_path, currentDecl.entrypoint, {
              schema_version: 'opl-connect-provider-invoke.v1',
              provider_type: providerType,
              connection: invokeInput.connection,
              secret: invokeInput.secret,
              consumer_package_id: invokeInput.consumer_package_id,
              capability_id: invokeInput.capability_id,
              invocation_id: invokeInput.invocation_id,
              input: invokeInput.input,
            });
          },
        };
        this.connectService.registerProvider(provider);
        this.#registeredProviderTypes.add(providerType);
      }
    }
  }

  getCapabilitiesForProviderType(providerType: string): Array<{
    readonly capability_id: string;
    readonly title: unknown;
    readonly risk: 'read' | 'local_write' | 'external_write';
  }> {
    if (providerType === 'opl.cloud') {
      return [
        {
          capability_id: 'cloud.status',
          title: { 'zh-CN': '读取 OPL Cloud 状态', 'en-US': 'Read OPL Cloud status' },
          risk: 'read',
        },
        {
          capability_id: 'catalog.entitlements.read',
          title: { 'zh-CN': '读取云端软件目录授权', 'en-US': 'Read cloud catalog entitlements' },
          risk: 'read',
        },
      ];
    }
    const enabledPackages = this.packService.list({ enabledOnly: true });
    for (const pkg of enabledPackages) {
      const decl = pkg.manifest.provides?.connection_providers?.find((p) => p.provider_type === providerType);
      if (decl) {
        return decl.capabilities.map((cap) => ({
          capability_id: cap.id,
          title: cap.title,
          risk: cap.risk,
        }));
      }
    }
    return [];
  }

  assertNoPluginsMirrorDir(packageDir: string, manifest: OplPackageManifestV2): void {
    const pluginName = resolveCodexPluginName(manifest);
    const candidates = [...new Set([pluginName, manifest.identity.id])];
    for (const name of candidates) {
      const mirrorPath = path.join(packageDir, 'plugins', name);
      if (fs.existsSync(mirrorPath)) {
        throw new PackError(
          'INVALID_MANIFEST',
          `Package '${manifest.identity.id}' contains forbidden plugins/${name}/ source mirror directory; remove plugins/${name}/ and keep canonical v2 files at the package root.`,
          { package_id: manifest.identity.id, forbidden_dir: `plugins/${name}` },
        );
      }
    }
  }

  async probeCliExtensions(packageRoot: string, manifest: OplPackageManifestV2): Promise<void> {
    const reservedNamespaces = new Set(['daemon', 'workspace', 'knowledge', 'sources', 'pack', 'connect', 'runway', 'ledger']);
    const extensions = manifest.provides?.cli_extensions ?? [];
    if (extensions.length === 0) return;

    const existingOwnerByNamespace = new Map<string, string>();
    for (const pkg of this.packService.list()) {
      if (pkg.package_id === manifest.identity.id) continue;
      for (const existingExt of pkg.manifest.provides?.cli_extensions ?? []) {
        existingOwnerByNamespace.set(existingExt.namespace, pkg.package_id);
      }
    }

    const declaredInManifest = new Set<string>();
    for (const ext of extensions) {
      if (reservedNamespaces.has(ext.namespace)) {
        throw new PackError(
          'INVALID_MANIFEST',
          `Extension '${manifest.identity.id}' cli_extensions namespace '${ext.namespace}' collides with reserved core namespace.`,
          { package_id: manifest.identity.id, namespace: ext.namespace },
        );
      }
      if (declaredInManifest.has(ext.namespace)) {
        throw new PackError(
          'INVALID_MANIFEST',
          `Extension '${manifest.identity.id}' declares duplicate cli_extensions namespace '${ext.namespace}'.`,
          { package_id: manifest.identity.id, namespace: ext.namespace },
        );
      }
      declaredInManifest.add(ext.namespace);

      const existingOwner = existingOwnerByNamespace.get(ext.namespace);
      if (existingOwner) {
        throw new PackError(
          'INVALID_MANIFEST',
          `Extension '${manifest.identity.id}' cli_extensions namespace '${ext.namespace}' collides with already-installed package '${existingOwner}'.`,
          { package_id: manifest.identity.id, namespace: ext.namespace, colliding_package_id: existingOwner },
        );
      }

      if (ext.entrypoint.kind === 'esm_module') {
        const res = await runEsmEntrypoint(packageRoot, ext.entrypoint, 'probe_cli_ext', {
          package_id: manifest.identity.id,
          namespace: ext.namespace,
        });
        if (!res || typeof res !== 'object') {
          throw new PackError(
            'INVALID_MANIFEST',
            `Extension '${manifest.identity.id}' cli_extensions '${ext.namespace}' failed probe.`,
          );
        }
      } else {
        await runCliEntrypoint(packageRoot, ext.entrypoint, {
          action: 'describe',
          package_id: manifest.identity.id,
          namespace: ext.namespace,
        });
      }
    }
  }

  async linkPackage(input: {
    readonly dir: string;
    readonly syncCodex?: boolean;
    readonly clientContext?: ClientContext;
  }): Promise<ReturnType<PackService['link']>> {
    const { realRoot, manifest } = readPackageManifestFromDir(input.dir);
    this.assertNoPluginsMirrorDir(realRoot, manifest);
    const res = await this.packService.link(input);
    this.syncDeclaredProviders();
    this.appStateCache.invalidate();
    return res;
  }

  async installPackage(input: Parameters<PackService['install']>[0]): ReturnType<PackService['install']> {
    const res = await this.packService.install(input);
    this.syncDeclaredProviders();
    this.appStateCache.invalidate();
    return res;
  }

  async codexSync(input: {
    readonly packageId?: string;
    readonly importExternal?: boolean;
  } = {}): Promise<{
    readonly ok: true;
    readonly synced: readonly CodexSyncProjectionResult[];
    readonly imported_external: readonly InstalledPackageRecord[];
  }> {
    await this.#initialPackageDiscovery;
    try {
      const result = await this.packService.codexSync({
        ...input,
        importExternal: input.importExternal ?? true,
        requireReadback: true,
      });
      return { ok: true, ...result };
    } finally {
      this.appStateCache.invalidate();
    }
  }

  verifyLedgerTask(taskId: string, checkFileHashes = true): ReturnType<typeof verifyTaskLineage> {
    const task = this.runwayRuntime.getTask(taskId);
    const ws = this.workspaceService.getWorkspace(task.task.workspace_id);
    return verifyTaskLineage(this.db, taskId, {
      workspace_root: ws.root_path,
      check_file_hashes: checkFileHashes,
      attempt_artifact_root: this.attemptArtifactDir(),
    });
  }

  attemptArtifactDir(): string {
    return path.join(this.paths.state_dir, 'runway', 'attempt-artifacts');
  }

  doctor(includeFirstRun = false, { repairPermissions = true } = {}): Record<string, unknown> {
    const jmRow = this.db.prepare('PRAGMA journal_mode').get() as { journal_mode?: string } | undefined;
    const fkRow = this.db.prepare('PRAGMA foreign_keys').get() as { foreign_keys?: number } | undefined;
    const btRow = this.db.prepare('PRAGMA busy_timeout').get() as { timeout?: number; busy_timeout?: number } | undefined;
    const syncRow = this.db.prepare('PRAGMA synchronous').get() as { synchronous?: number } | undefined;
    const tempRow = this.db.prepare('PRAGMA temp_store').get() as { temp_store?: number } | undefined;
    const migRow = this.db.prepare('SELECT MAX(version) AS max_version FROM schema_migrations').get() as
      | { max_version?: number }
      | undefined;

    const pragmas = {
      journal_mode: String(jmRow?.journal_mode ?? '').toLowerCase(),
      foreign_keys: Number(fkRow?.foreign_keys ?? 0),
      busy_timeout: Number(btRow?.timeout ?? btRow?.busy_timeout ?? 0),
      synchronous: Number(syncRow?.synchronous ?? 0),
      temp_store: Number(tempRow?.temp_store ?? 0),
    };

    const permissionTargets = [
      this.paths.session_file,
      this.paths.lock_file,
      ...(process.platform !== 'win32' ? [this.paths.socket_path] : []),
    ];
    const permissions: Array<{
      readonly path: string;
      readonly exists: boolean;
      readonly previous_mode?: string;
      readonly current_mode?: string;
      readonly repaired: boolean;
      readonly error?: string;
    }> = [];
    for (const targetPath of permissionTargets) {
      if (!fs.existsSync(targetPath)) {
        permissions.push({ path: targetPath, exists: false, repaired: false });
        continue;
      }
      if (process.platform === 'win32') {
        permissions.push({ path: targetPath, exists: true, repaired: false });
        continue;
      }
      const prevMode = fs.statSync(targetPath).mode & 0o777;
      const prevStr = prevMode.toString(8).padStart(4, '0');
      if (repairPermissions && prevMode !== 0o600) {
        try {
          fs.chmodSync(targetPath, 0o600);
          permissions.push({
            path: targetPath,
            exists: true,
            previous_mode: prevStr,
            current_mode: '0600',
            repaired: true,
          });
        } catch (error) {
          permissions.push({
            path: targetPath,
            exists: true,
            previous_mode: prevStr,
            current_mode: prevStr,
            repaired: false,
            error: error instanceof Error ? error.message : String(error),
          });
        }
      } else {
        permissions.push({
          path: targetPath,
          exists: true,
          previous_mode: prevStr,
          current_mode: prevStr,
          repaired: false,
        });
      }
    }

    const packages = this.packService.list();
    return {
      ok: true,
      version: this.version,
      api_version: '2.0',
      pid: process.pid,
      pragmas,
      permissions,
      sqlite: {
        pragmas,
        schema_version: Number(migRow?.max_version ?? 0),
        db_file: this.paths.db_file,
      },
      paths: {
        ...this.paths,
        marketplace_root: this.marketplaceRoot,
      },
      ...(includeFirstRun
        ? {
            first_run: {
              needs_onboarding: packages.length === 0,
              installed_package_count: packages.length,
            },
          }
        : {}),
    };
  }

  listCliExtensions(): DiscoveredCliExtension[] {
    const enabled = this.packService.list({ enabledOnly: true });
    const out: DiscoveredCliExtension[] = [];
    for (const pkg of enabled) {
      for (const ext of pkg.manifest.provides?.cli_extensions ?? []) {
        out.push({
          package_id: pkg.package_id,
          namespace: ext.namespace,
          install_path: pkg.install_path,
          entrypoint: ext.entrypoint,
        });
      }
    }
    return out;
  }

  async shutdown(): Promise<void> {
    if (this.#closed) return;
    this.#closed = true;
    this.#discoveryAbort.abort();
    if (this.#engineUpdateBootTimer) {
      clearTimeout(this.#engineUpdateBootTimer);
      this.#engineUpdateBootTimer = null;
    }
    if (this.#engineUpdateIntervalTimer) {
      clearInterval(this.#engineUpdateIntervalTimer);
      this.#engineUpdateIntervalTimer = null;
    }

    try {
      this.scheduleRunner.stop();
    } catch {
      // ignore
    }

    try {
      await this.runwayRuntime.detachOnShutdown();
    } catch {
      // ignore detach errors during shutdown
    }

    if (this.#backgroundStagePromises.size > 0) {
      await Promise.race([
        Promise.allSettled([...this.#backgroundStagePromises]),
        new Promise<void>((resolve) => setTimeout(resolve, 2_000)),
      ]);
    }

    await this.#initialPackageDiscovery;
    await this.appStateCache.dispose();
    await waitForAgyVersionProbe();
    await disposeWarmContributionPools();
    try {
      this.db.exec('PRAGMA wal_checkpoint(TRUNCATE);');
    } catch {
      // ignore checkpoint errors if already closed
    }

    try {
      this.db.close();
    } catch {
      // ignore
    }

    try {
      fs.rmSync(this.paths.socket_path, { force: true });
    } catch {
      // ignore
    }
    try {
      fs.rmSync(this.paths.session_file, { force: true });
    } catch {
      // ignore
    }
    this.lock.release();
  }
}
