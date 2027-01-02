import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { ConsumerBindTokenAuthority } from '@opl/connect';
import { isProcessAlive, isRecord, newId, nowIso, type ClientContext, type SqliteDb } from '@opl/core';
import {
  MAX_LEDGER_REF_LENGTH,
  countRouteBackEntries,
  queryArtifacts,
  queryDebts,
  queryReceipts,
  queryTimeline,
  type AppendLedgerEntryInput,
  type ArtifactRefPayload,
  type LedgerEntry,
  type QualityDebtRecord,
} from '@opl/ledger';
import {
  readAgentStageManifest,
  resolveSafePackagePath,
  type AgentProgressFirstPolicy,
  type AgentStageDescriptor,
  type InstalledPackageRecord,
  type PackStore,
} from '@opl/pack';
import {
  resolveConfinedReadPath,
  resolveConfinedWritePath,
  sha256Prefixed,
  type WorkspaceService,
} from '@opl/workspace';

import { RunwayError } from '../errors.ts';
import type { ExecutorRegistry } from '../executors/registry.ts';
import type {
  ExecutionOutcome,
  ExecutorCapabilities,
  ExecutorEvent,
  ExecutorHealthStatus,
  StageExecutionRequest,
  StageMcpServerConfig,
} from '../executors/spi.ts';
import type { RunwayStore } from '../store/spi.ts';
import { recordCapabilityCall, taskCapabilityCalls } from '../store/capability-call-receipts.ts';
import { extractDomainStageOutcome, sanitizeSafeLedgerRefs } from './domain-closeout.ts';
import {
  validateStagePromptTransport,
  renderStageContextSections,
  resolveStageContext,
  StageContextError,
  type StageContextBundle,
} from './stage-context.ts';
import {
  normalizeArtifactDomain,
  type AttemptRole,
  type CancelTaskInput,
  type CreateTaskInput,
  type ListTasksFilter,
  type PauseTaskInput,
  type ReconcileReport,
  type ResolveHumanGateInput,
  type ResolveHumanGateResult,
  type ResumeTaskInput,
  type RunningAttemptContext,
  type RunwayChangedEvent,
  type SandboxMode,
  type StageRunRow,
  type TaskBundle,
  type TaskControlResult,
  type TaskRow,
  type TaskStatus,
} from '../types.ts';
import { LeaseManager } from './lease-manager.ts';

const MAX_LEDGER_SUMMARY_LENGTH = 1_800;
const MAX_LEDGER_CODE_LENGTH = 128;

const WORKSPACE_SNAPSHOT_IGNORED_DIRS = new Set([
  '.git', 'node_modules', '.codegraph', 'dist', '.opl', '.venv', 'venv',
  '__pycache__', '.pytest_cache', '.mypy_cache', '.ruff_cache', '.next',
  '.nuxt', '.turbo', 'coverage', 'target',
]);
const DEFAULT_MAX_WORKSPACE_SNAPSHOT_FILES = 20_000;
const MAX_WORKSPACE_SNAPSHOT_FILE_BYTES = 10n * 1024n * 1024n;

interface WorkspaceFileDigest {
  readonly sha256?: string;
}

interface WorkspaceFileSnapshot extends WorkspaceFileDigest {
  readonly size: bigint;
  readonly mtimeNs: bigint;
  readonly ino: bigint;
}

interface WorkspaceSnapshot {
  readonly files: ReadonlyMap<string, WorkspaceFileSnapshot | WorkspaceFileDigest>;
  readonly truncated: boolean;
  readonly startedNs?: bigint;
  readonly artifactDomain?: readonly string[] | null;
}

function resolveScopedSweepEntry(
  workspaceRoot: string,
  domainRel: string,
): { readonly abs: string; readonly rel: string; readonly isDir: boolean } | null {
  const segments = domainRel.split('/');
  let curAbs = workspaceRoot;
  for (let i = 0; i < segments.length; i += 1) {
    const seg = segments[i]!;
    if (!seg || seg === '.' || seg === '..' || seg === '.DS_Store') return null;
    const isLast = i === segments.length - 1;
    if (!isLast && WORKSPACE_SNAPSHOT_IGNORED_DIRS.has(seg)) return null;
    curAbs = path.join(curAbs, seg);
    let st: fs.Stats;
    try {
      st = fs.lstatSync(curAbs);
    } catch {
      return null;
    }
    if (st.isSymbolicLink()) return null;
    if (isLast) {
      if (st.isDirectory()) {
        if (WORKSPACE_SNAPSHOT_IGNORED_DIRS.has(seg)) return null;
        return { abs: curAbs, rel: domainRel, isDir: true };
      }
      if (st.isFile()) {
        return { abs: curAbs, rel: domainRel, isDir: false };
      }
      return null;
    }
    if (!st.isDirectory()) return null;
  }
  return null;
}

function* workspaceSnapshotEntries(
  workspaceRoot: string,
  artifactDomain?: readonly string[] | null,
) {
  const queue: Array<{ abs: string; rel: string }> = [];
  if (artifactDomain !== undefined && artifactDomain !== null) {
    if (artifactDomain.length === 0) return;
    for (const domainEntry of artifactDomain) {
      const target = resolveScopedSweepEntry(workspaceRoot, domainEntry);
      if (!target) continue;
      if (target.isDir) {
        queue.push({ abs: target.abs, rel: target.rel });
      } else {
        yield { abs: target.abs, rel: target.rel };
      }
    }
  } else {
    queue.push({ abs: workspaceRoot, rel: '' });
  }
  for (let index = 0; index < queue.length; index += 1) {
    const current = queue[index]!;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(current.abs, { withFileTypes: true });
    } catch {
      continue;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (entry.name === '.DS_Store' || entry.isSymbolicLink()) continue;
      const rel = current.rel ? current.rel + '/' + entry.name : entry.name;
      const abs = path.join(current.abs, entry.name);
      if (entry.isDirectory() && !WORKSPACE_SNAPSHOT_IGNORED_DIRS.has(entry.name)) {
        queue.push({ abs, rel });
      } else if (entry.isFile()) {
        yield { abs, rel };
      }
    }
  }
}

function attemptArtifactSegment(id: string): string {
  return /^[A-Za-z0-9_-]{1,128}$/.test(id) ? id : `~${sha256Prefixed(id).slice('sha256:'.length)}`;
}

function sanitizeLedgerSummary(raw: string | undefined, fallback: string, maxLen = MAX_LEDGER_SUMMARY_LENGTH): string {
  const redacted = (raw ?? '')
    .replace(/data:[^;\s]+(?:;[^;\s]+)*;base64,[A-Za-z0-9+/=]*/gi, '[REDACTED_DATA_URI]')
    .replace(/-----BEGIN [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----|$)/g, '[REDACTED_PRIVATE_KEY]')
    .replace(/\b(?:sk-[A-Za-z0-9_-]{8,}|ghp_[A-Za-z0-9_]{8,}|Bearer\s+[A-Za-z0-9._+/=-]{8,})(?=\s|$|['",;}\])])/g, '[REDACTED_TOKEN]')
    .replace(/\s+/g, ' ')
    .trim();
  const base = redacted.length > 0 ? redacted : fallback;
  if (base.length <= maxLen) return base;
  return `${base.slice(0, Math.max(1, maxLen - 3))}...`;
}

function sanitizeLedgerCode(raw: string | undefined, fallback: string): string {
  return sanitizeLedgerSummary(raw, fallback, MAX_LEDGER_CODE_LENGTH);
}

const DEFAULT_MAX_ROUTE_BACK_ROUNDS = 3;

function isWithinWriteDomain(relPath: string, allowedDomain: readonly string[]): boolean {
  const normalized = relPath.replace(/\\+/g, '/').replace(/^\.\/+/, '');
  return allowedDomain.some((prefix) => normalized === prefix || normalized.startsWith(`${prefix}/`));
}

// Review a private copy. Restoring before-images in the author's workspace would
// undo concurrent edits and could delete files outside the snapshot size budget.
function reviewFileVersion(file: string): string | undefined {
  const stat = fs.lstatSync(file, { bigint: true, throwIfNoEntry: false });
  return stat && [stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join('/');
}

async function executeScopedReview(
  req: StageExecutionRequest,
  domain: readonly string[],
  execute: (request: StageExecutionRequest) => Promise<ExecutionOutcome>,
  isCurrent: () => boolean,
): Promise<ExecutionOutcome> {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'opl-review-'));
  try {
    const copies = new Map<string, string>();
    const originals = new Map<string, string>();
    for (const { abs, rel } of workspaceSnapshotEntries(req.workspace_root)) {
      const file = path.join(root, rel);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      if (isWithinWriteDomain(rel, domain)) originals.set(rel, reviewFileVersion(abs)!);
      fs.copyFileSync(abs, file, fs.constants.COPYFILE_FICLONE);
      copies.set(rel, reviewFileVersion(file)!);
    }
    const outcome = await execute({
      ...req, workspace_root: root, prompt: req.prompt.replaceAll(req.workspace_root, () => root),
    });
    if (outcome.status !== 'succeeded' || !isCurrent()) return outcome;
    const changed: string[] = [];
    for (const { abs, rel } of workspaceSnapshotEntries(root)) {
      if (copies.get(rel) !== reviewFileVersion(abs)) changed.push(rel);
      copies.delete(rel);
    }
    const unauthorized = [...changed, ...copies.keys()].filter(rel => !isWithinWriteDomain(rel, domain));
    if (unauthorized.length) {
      return {
        ...outcome, status: 'failed', artifact_refs: [],
        error: {
          code: 'REVIEWER_MUTATED_UPSTREAM_ARTIFACT', retryable: false,
          message: `Reviewer changed files outside review_write_domain (${unauthorized.slice(0, 5).join(', ')}). The review copy was discarded.`,
        },
      };
    }
    for (const rel of changed) {
      const target = resolveConfinedWritePath(req.workspace_root, rel).resolvedPath;
      fs.mkdirSync(path.dirname(target), { recursive: true });
      const tmp = path.join(path.dirname(target), `.${newId('review')}.tmp`);
      try {
        fs.copyFileSync(path.join(root, rel), tmp, fs.constants.COPYFILE_EXCL);
        const fd = fs.openSync(tmp, 'r');
        try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
        if (reviewFileVersion(target) !== originals.get(rel)) {
          // Keep a concurrent human edit. Publish this review alongside it.
          const parsed = path.parse(target);
          fs.renameSync(tmp, path.join(parsed.dir, `${parsed.name}.${attemptArtifactSegment(req.attempt_id)}${parsed.ext}`));
        } else {
          fs.renameSync(tmp, target);
        }
      } finally {
        fs.rmSync(tmp, { force: true });
      }
    }
    return outcome;
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

export interface RunwayRuntimeOptions {
  readonly db: SqliteDb;
  readonly store: RunwayStore;
  readonly registry: ExecutorRegistry;
  readonly workspaceService: WorkspaceService;
  readonly packStore?: PackStore;
  readonly bindTokenAuthority?: ConsumerBindTokenAuthority;
  readonly trustedHostClientContext?: ClientContext;
  readonly daemonSessionId?: string;
  readonly leaseManager?: LeaseManager;
  readonly heartbeatIntervalMs?: number;
  readonly leaseTtlMs?: number;
  readonly expirySweepIntervalMs?: number;
  readonly gracefulInterruptMs?: number;
  readonly preSnapshotDir?: string;
  readonly maxWorkspaceSnapshotFiles?: number;
  readonly maxRouteBackRounds?: number;
  readonly attemptArtifactDir?: string;
  readonly onRunwayChanged?: (event: RunwayChangedEvent) => void;
  readonly now?: () => Date;
}

export interface StageHandoffPacket {
  readonly task_id: string;
  readonly stage_run_id: string;
  readonly stage_id: string;
  readonly seq_no: number;
  readonly workspace_root: string;
  readonly knowledge_snapshot_refs: readonly string[];
  readonly skill_dirs: readonly string[];
  readonly mcp_servers: readonly StageMcpServerConfig[];
  readonly consumer_bind_token?: string;
  readonly stage_context?: StageContextBundle;
  readonly preflight_brief?: string;
  readonly prior_artifacts: readonly LedgerEntry<'artifact_ref'>[];
  readonly open_debts: readonly QualityDebtRecord[];
  readonly prior_receipts: readonly LedgerEntry<'owner_receipt'>[];
  readonly prior_timeline: readonly LedgerEntry[];
}

export interface ExecuteStageOptions {
  readonly reviewed_attempt_id?: string;
  readonly role?: AttemptRole;
  readonly sandbox_mode?: SandboxMode;
  readonly review_write_domain?: readonly string[] | null;
  readonly require_deliverable_artifact?: boolean;
  readonly max_route_back_rounds?: number;
  readonly model_id?: string;
  readonly reasoning_effort?: StageExecutionRequest['reasoning_effort'];
  readonly resume_session_ref?: string;
  readonly timeout_ms?: number;
  readonly prompt_override?: string;
  readonly complete_stage_status?: 'completed' | 'awaiting_review';
  readonly artifact_domain?: readonly string[] | null;
  readonly extra_skill_dirs?: readonly string[];
  readonly extra_mcp_servers?: readonly StageMcpServerConfig[];
  readonly json_schema?: StageExecutionRequest['json_schema'];
  readonly metadata?: Readonly<Record<string, unknown>>;
}

export interface ExecuteStageResult {
  readonly attempt_id: string;
  readonly stage_run: StageRunRow;
  readonly task: TaskRow;
  readonly outcome: ExecutionOutcome;
  readonly ledger_entries: readonly LedgerEntry[];
}

export class RunwayRuntime {
  readonly #db: SqliteDb;
  readonly #store: RunwayStore;
  readonly #registry: ExecutorRegistry;
  readonly #workspaceService: WorkspaceService;
  readonly #packStore?: PackStore;
  readonly #bindTokenAuthority?: ConsumerBindTokenAuthority;
  readonly #trustedHostClientContext?: ClientContext;
  readonly #daemonSessionId: string;
  readonly #leaseManager: LeaseManager;
  readonly #preSnapshotDir: string;
  readonly #maxWorkspaceSnapshotFiles: number;
  readonly #defaultMaxRouteBackRounds: number;
  readonly #attemptArtifactDir?: string;
  readonly #onRunwayChanged?: (event: RunwayChangedEvent) => void;
  readonly #now: () => Date;
  readonly #reattachPromises = new Set<Promise<void>>();

  constructor(options: RunwayRuntimeOptions) {
    this.#db = options.db;
    this.#store = options.store;
    this.#registry = options.registry;
    this.#workspaceService = options.workspaceService;
    this.#packStore = options.packStore;
    this.#bindTokenAuthority = options.bindTokenAuthority;
    this.#trustedHostClientContext = options.trustedHostClientContext;
    this.#daemonSessionId = options.daemonSessionId ?? newId('runway_sess');
    this.#preSnapshotDir =
      options.preSnapshotDir ?? path.join(os.tmpdir(), 'opl-runway-pre-snapshots');
    const maxSnapshotFiles = options.maxWorkspaceSnapshotFiles ?? Number(process.env.OPL_RUNWAY_SNAPSHOT_MAX_FILES);
    this.#maxWorkspaceSnapshotFiles = Number.isSafeInteger(maxSnapshotFiles) && maxSnapshotFiles > 0
      ? maxSnapshotFiles
      : DEFAULT_MAX_WORKSPACE_SNAPSHOT_FILES;
    this.#defaultMaxRouteBackRounds =
      options.maxRouteBackRounds !== undefined && Number.isInteger(options.maxRouteBackRounds) && options.maxRouteBackRounds >= 0
        ? options.maxRouteBackRounds
        : DEFAULT_MAX_ROUTE_BACK_ROUNDS;
    this.#attemptArtifactDir = options.attemptArtifactDir;
    this.#onRunwayChanged = options.onRunwayChanged;
    this.#now = options.now ?? (() => new Date());
    this.#leaseManager =
      options.leaseManager
      ?? new LeaseManager({
        store: options.store,
        heartbeatIntervalMs: options.heartbeatIntervalMs,
        leaseTtlMs: options.leaseTtlMs,
        expirySweepIntervalMs: options.expirySweepIntervalMs,
        gracefulInterruptMs: options.gracefulInterruptMs,
        now: options.now,
      });
  }

  get store(): RunwayStore {
    return this.#store;
  }

  get leaseManager(): LeaseManager {
    return this.#leaseManager;
  }

  get registry(): ExecutorRegistry {
    return this.#registry;
  }

  start(): void {
    this.#leaseManager.startExpirySweep(async (ctx) => {
      await this.reconcileAttemptContext(ctx);
    });
  }

  async detachOnShutdown(): Promise<void> {
    this.#leaseManager.detachAll();
    if (this.#reattachPromises.size > 0) {
      await Promise.allSettled([...this.#reattachPromises]);
    }
  }

  listExecutors(): ExecutorCapabilities[] {
    return this.#registry.listCapabilities();
  }

  async healthCheckExecutors(): Promise<
    Record<string, ExecutorHealthStatus & { readonly capabilities: ExecutorCapabilities }>
  > {
    return await this.#registry.healthCheckAll();
  }

  createTask(input: CreateTaskInput): TaskBundle {
    return this.#store.createTask(input);
  }

  getTask(taskId: string) {
    return { ...this.#store.getTask(taskId), capability_call_receipts: taskCapabilityCalls(this.#db, taskId) };
  }

  listTasks(filter?: ListTasksFilter): {
    readonly tasks: TaskRow[];
    readonly stage_runs: StageRunRow[];
  } {
    return this.#store.listTasks(filter);
  }

  async pauseTask(input: PauseTaskInput): Promise<TaskControlResult> {
    const reason = input.reason?.trim() || 'paused_by_human';
    const result = this.#store.pauseTaskAtomic(input);
    await this.#leaseManager.interruptTask(input.task_id, reason);

    // Converge any remaining 'running' attempts (e.g. reattached PID-watcher or untracked attempts)
    // only AFTER process termination has completed, preserving crash-before-kill reconcile() invariants.
    const latest = this.#store.getTask(input.task_id);
    for (const att of latest.attempts) {
      if (att.status !== 'running') continue;
      await this.#leaseManager.interruptAttempt(att.attempt_id, reason);
      this.#store.markAttemptInterrupted(att.attempt_id, 'paused_by_human_preserved', {
        task_id: input.task_id,
        stage_run_id: att.stage_run_id,
      });
    }

    return result;
  }

  resumeTask(input: ResumeTaskInput): TaskControlResult {
    return this.#store.resumeTaskAtomic(input);
  }

  async cancelTask(input: CancelTaskInput): Promise<TaskControlResult> {
    const result = this.#store.cancelTaskAtomic(input);
    await this.#leaseManager.interruptTask(
      input.task_id,
      input.reason?.trim() || 'cancelled_by_human',
    );
    return result;
  }

  resolveHumanGate(input: ResolveHumanGateInput): ResolveHumanGateResult {
    return this.#store.resolveHumanGateAtomic(input);
  }

  async interruptTask(taskId: string, reason: string): Promise<number> {
    return await this.#leaseManager.interruptTask(taskId, reason);
  }

  async buildStageHandoffPacket(
    task: TaskRow,
    stageRun: StageRunRow,
  ): Promise<StageHandoffPacket> {
    const workspace = this.#workspaceService.getWorkspace(task.workspace_id);

    const stageSnapshots = this.#workspaceService.listSnapshots({
      stage_run_id: stageRun.stage_run_id,
    });
    const workspaceSnapshots =
      stageSnapshots.length > 0
        ? stageSnapshots
        : this.#workspaceService.listSnapshots({ workspace_id: task.workspace_id });

    const snapshotDirSet = new Set<string>();
    for (const snap of workspaceSnapshots) {
      try {
        const src = this.#workspaceService.getSource(snap.source_id);
        if (src.status === 'active' && fs.existsSync(src.root_path)) {
          snapshotDirSet.add(src.root_path);
        }
      } catch {
        // Ignore unavailable or removed source
      }
    }
    try {
      for (const src of this.#workspaceService.listSources(task.workspace_id)) {
        if (src.status === 'active' && fs.existsSync(src.root_path)) {
          snapshotDirSet.add(src.root_path);
        }
      }
    } catch {
      // Ignore source listing issues if workspace has no valid sources
    }

    const priorArtifacts = queryArtifacts(this.#db, { task_id: task.task_id });
    const openDebts = queryDebts(this.#db, { task_id: task.task_id, unresolved_only: true });
    const priorReceipts = queryReceipts(this.#db, { task_id: task.task_id });
    const priorTimeline = queryTimeline(this.#db, { task_id: task.task_id });

    const skillDirSet = new Set<string>();
    const mcpServers: StageMcpServerConfig[] = [];
    let consumerBindToken: string | undefined;
    let stageContext: StageContextBundle | null = null;
    let preflightBrief: string | undefined;

    const addResolvedSkillCandidate = (candPath: string): void => {
      try {
        if (!fs.existsSync(candPath)) return;
        const stat = fs.statSync(candPath);
        if (stat.isDirectory() && fs.existsSync(path.join(candPath, 'SKILL.md'))) {
          skillDirSet.add(candPath);
        } else if (stat.isFile() && path.basename(candPath) === 'SKILL.md') {
          skillDirSet.add(path.dirname(candPath));
        }
      } catch {
        // Elastic best-effort: never block stage execution on optional skill candidates
      }
    };

    if (task.agent_id && this.#packStore) {
      const pkg = this.#packStore.getInstalledPackage(task.agent_id);
      if (pkg && pkg.enabled) {
        const allowSymlinks = pkg.install_mode === 'dev_link';
        const stagesRef = pkg.manifest.provides?.agent?.stages_ref;
        if (stagesRef) {
          stageContext = resolveStageContext({
            installPath: pkg.install_path,
            stagesRef,
            stageId: stageRun.stage_id,
            allowSymlinks,
          });
        }
        for (const skill of pkg.manifest.provides?.skills ?? []) {
          try {
            const absSkillDir = resolveSafePackagePath(pkg.install_path, skill.path, { allowSymlinks });
            if (fs.existsSync(absSkillDir)) {
              skillDirSet.add(absSkillDir);
            }
          } catch {
            // Skip invalid/escaping paths safely
          }
        }
        if (stagesRef) {
          const parsedManifest = readAgentStageManifest(pkg.install_path, stagesRef, { allowSymlinks });
          const activeStage = parsedManifest.ok
            ? parsedManifest.stages.find((s) => s.stage_id === stageRun.stage_id)
            : undefined;
          if (activeStage) {
            for (const skillRef of activeStage.skill_refs ?? []) {
              try {
                const resolved = resolveSafePackagePath(pkg.install_path, skillRef, { allowSymlinks });
                addResolvedSkillCandidate(resolved);
              } catch {
                // Non-blocking fallback when optional local skill_ref cannot resolve
              }
            }

            const depSkillIds = [
              ...(activeStage.dependency_skill_ids ?? []),
              ...(activeStage.scholar_skill_ids ?? []),
            ];
            if (depSkillIds.length > 0) {
              const declaredDepPackages = pkg.manifest.dependencies?.packages?.map((d) => d.id) ?? [];
              const installedExtensionIds = this.#packStore
                .listInstalledPackages()
                .filter((candidate) => candidate.enabled && candidate.manifest.identity.intent === 'extension')
                .map((candidate) => candidate.package_id);
              const candidateDepIds = [...new Set([
                ...declaredDepPackages,
                ...installedExtensionIds,
              ])];
              for (const depPkgId of candidateDepIds) {
                try {
                  const depPkg = this.#packStore.getInstalledPackage(depPkgId);
                  if (!depPkg || !depPkg.enabled) continue;
                  const depAllowSymlinks = depPkg.install_mode === 'dev_link';
                  for (const reqSkillId of depSkillIds) {
                    const provided = depPkg.manifest.provides?.skills?.find((s) => s.id === reqSkillId);
                    if (provided) {
                      try {
                        addResolvedSkillCandidate(
                          resolveSafePackagePath(depPkg.install_path, provided.path, { allowSymlinks: depAllowSymlinks }),
                        );
                      } catch {
                        // Ignore invalid provided skill path
                      }
                    }
                    try {
                      addResolvedSkillCandidate(
                        resolveSafePackagePath(depPkg.install_path, `skills/${reqSkillId}`, { allowSymlinks: depAllowSymlinks }),
                      );
                    } catch {
                      // Ignore conventional skill lookup miss
                    }
                  }
                } catch {
                  // Never block if optional companion package is absent
                }
              }
            }

            if (activeStage.preflight_command && activeStage.preflight_command.length > 0) {
              try {
                const [cmd, ...rawArgs] = activeStage.preflight_command;
                const resolvedArgs = rawArgs.map((arg) => {
                  if (arg.startsWith('-') || path.isAbsolute(arg)) return arg;
                  try {
                    const inPkg = resolveSafePackagePath(pkg.install_path, arg, { allowSymlinks });
                    if (fs.existsSync(inPkg)) return inPkg;
                  } catch {
                    // Keep raw arg if not a package-relative file
                  }
                  return arg;
                });
                const childEnv = { ...process.env };
                delete childEnv.NODE_TEST_CONTEXT;
                const rawOut = execFileSync(cmd!, resolvedArgs, {
                  cwd: workspace.root_path,
                  timeout: 1500,
                  maxBuffer: 64 * 1024,
                  encoding: 'utf8',
                  stdio: ['ignore', 'pipe', 'ignore'],
                  env: {
                    ...childEnv,
                    OPL_PACKAGE_ROOT: pkg.install_path,
                    OPL_WORKSPACE_ROOT: workspace.root_path,
                  },
                });
                const trimmed = rawOut.replace(/\0/g, '').trim();
                if (trimmed) {
                  preflightBrief = trimmed.slice(0, 4096);
                }
              } catch {
                // Best-effort preflight: silently bypass on missing runtime, timeout, or non-zero exit
              }
            }
          }
        }
        for (const srv of pkg.manifest.provides?.mcp_servers ?? []) {
          mcpServers.push({
            id: srv.id,
            transport: srv.transport,
            ...(srv.command ? { command: srv.command } : {}),
            ...(srv.args ? { args: [...srv.args] } : {}),
            ...(srv.url ? { url: srv.url } : {}),
          });
        }

        if (this.#bindTokenAuthority && this.#trustedHostClientContext) {
          try {
            const issued = await this.#bindTokenAuthority.issueConsumerBindToken(
              this.#trustedHostClientContext,
              {
                session_id: this.#daemonSessionId,
                consumer_package_id: pkg.package_id,
              },
            );
            consumerBindToken = issued.token;
          } catch {
            // Optional bind token issuance; do not block stages without connect grants
          }
        }
      }
    }

    return {
      task_id: task.task_id,
      stage_run_id: stageRun.stage_run_id,
      stage_id: stageRun.stage_id,
      seq_no: stageRun.seq_no,
      workspace_root: workspace.root_path,
      knowledge_snapshot_refs: [...snapshotDirSet],
      skill_dirs: [...skillDirSet],
      mcp_servers: mcpServers,
      ...(consumerBindToken ? { consumer_bind_token: consumerBindToken } : {}),
      ...(stageContext ? { stage_context: stageContext } : {}),
      ...(preflightBrief ? { preflight_brief: preflightBrief } : {}),
      prior_artifacts: priorArtifacts,
      open_debts: openDebts,
      prior_receipts: priorReceipts,
      prior_timeline: priorTimeline,
    };
  }

  formatStageHandoffPrompt(
    task: TaskRow,
    stageRun: StageRunRow,
    packet: StageHandoffPacket,
    promptOverride?: string,
  ): string {
    if (promptOverride !== undefined) {
      const policy = packet.stage_context ? renderStageContextSections(packet.stage_context, false) : [];
      return policy.length ? [promptOverride, ...policy].join('\n\n') : promptOverride;
    }
    const lines: string[] = [
      `Goal: ${task.goal_prompt}`,
      `Stage: ${stageRun.stage_id} (seq=${stageRun.seq_no}, executor=${stageRun.executor_id})`,
    ];
    if (packet.stage_context) {
      lines.push(...renderStageContextSections(packet.stage_context));
    }
    if (packet.preflight_brief) {
      lines.push(`Stage preflight:\n<opl_stage_preflight>\n${packet.preflight_brief}\n</opl_stage_preflight>`);
    }
    lines.push(`Workspace: ${packet.workspace_root}`);
    if (packet.knowledge_snapshot_refs.length > 0) {
      lines.push(`Knowledge snapshots: ${packet.knowledge_snapshot_refs.join(', ')}`);
    }
    if (packet.prior_artifacts.length > 0) {
      lines.push('Prior Ledger artifacts:');
      for (const art of packet.prior_artifacts) {
        lines.push(`- ${art.payload.path} (sha256=${art.payload.sha256}, owner=${art.owner_id})`);
      }
    }
    if (packet.open_debts.length > 0) {
      lines.push('Open quality debts:');
      for (const debt of packet.open_debts) {
        lines.push(
          `- ${debt.debt_key}: ${debt.entry.payload.summary ?? 'open debt'} (severity=${debt.entry.payload.severity ?? 'medium'})`,
        );
      }
    }
    const recentRouteBacks = packet.prior_timeline.filter(
      (entry): entry is LedgerEntry<'failed_path_note'> =>
        entry.entry_kind === 'failed_path_note' && entry.payload.code === 'stage_route_back',
    );
    if (recentRouteBacks.length > 0) {
      const latestRb = recentRouteBacks[recentRouteBacks.length - 1]!;
      lines.push(
        `Active route-back repair instructions (round=${String(latestRb.payload.round ?? recentRouteBacks.length)}): ${latestRb.payload.summary}`,
      );
    }
    if (packet.prior_receipts.length > 0) {
      lines.push(`Prior owner receipts: ${packet.prior_receipts.length}`);
    }
    return lines.join('\n');
  }

  #resolveInstalledAgentManifest(agentId?: string | null): {
    readonly pkg: InstalledPackageRecord;
    readonly stages: readonly AgentStageDescriptor[];
    readonly progressFirstPolicy?: AgentProgressFirstPolicy;
  } | null {
    if (!agentId || !this.#packStore) return null;
    const pkg = this.#packStore.getInstalledPackage(agentId);
    if (!pkg || !pkg.enabled) return null;
    const stagesRef = pkg.manifest.provides?.agent?.stages_ref;
    if (!stagesRef) return null;
    const parsed = readAgentStageManifest(pkg.install_path, stagesRef, {
      allowSymlinks: pkg.install_mode === 'dev_link',
    });
    if (!parsed.ok) return null;
    return {
      pkg,
      stages: parsed.stages,
      ...(parsed.progress_first_policy ? { progressFirstPolicy: parsed.progress_first_policy } : {}),
    };
  }

  #materializeNoOutputDiagnostic(
    workspaceRoot: string,
    info: {
      readonly task_id: string;
      readonly stage_run_id: string;
      readonly stage_id: string;
      readonly attempt_id: string;
      readonly executor_id: string;
      readonly role: AttemptRole;
      readonly summary_preview?: string;
      readonly created_at: string;
    },
  ): { readonly path: string; readonly sha256: string } | null {
    const relPath = `.opl/diagnostics/${attemptArtifactSegment(info.stage_id)}-${attemptArtifactSegment(info.attempt_id)}.no-output.json`;
    let tempPath: string | undefined;
    try {
      const target = resolveConfinedWritePath(workspaceRoot, relPath);
      fs.mkdirSync(path.dirname(target.resolvedPath), { recursive: true, mode: 0o700 });
      const resolved = resolveConfinedWritePath(workspaceRoot, relPath);
      const payloadBytes = Buffer.from(
        JSON.stringify(
          {
            surface_kind: 'opl_no_output_diagnostic.v1',
            code: 'zero_deliverable_output',
            task_id: info.task_id,
            stage_run_id: info.stage_run_id,
            stage_id: info.stage_id,
            attempt_id: info.attempt_id,
            executor_id: info.executor_id,
            role: info.role,
            ...(info.summary_preview ? { summary_preview: info.summary_preview } : {}),
            created_at: info.created_at,
          },
          null,
          2,
        ) + '\n',
        'utf8',
      );
      tempPath = path.join(path.dirname(resolved.resolvedPath), newId('.diag'));
      const fd = fs.openSync(tempPath, 'wx', 0o600);
      try {
        fs.writeFileSync(fd, payloadBytes);
        fs.fsyncSync(fd);
      } finally {
        fs.closeSync(fd);
      }
      fs.renameSync(tempPath, resolved.resolvedPath);
      return { path: resolved.normalizedRelPath, sha256: sha256Prefixed(payloadBytes) };
    } catch {
      if (tempPath) {
        try {
          fs.rmSync(tempPath, { force: true });
        } catch {
          // ignore
        }
      }
      return null;
    }
  }

  #recordStageContextBlocker(task: TaskRow, stageRun: StageRunRow, error: StageContextError): void {
    const message = sanitizeLedgerSummary(error.message, 'Stage instructions cannot be loaded.');
    const code = sanitizeLedgerCode(error.failure_code, 'stage_context_invalid');
    const queueBlocked = stageRun.status === 'queued';
    this.#store.commitStageTransitionAtomic({
      stage_run_id: stageRun.stage_run_id,
      expected_revision: stageRun.revision,
      expected_task_revision: task.revision,
      next_stage_status: queueBlocked ? 'human_gate' : stageRun.status,
      ...(queueBlocked ? {
        human_gate_json: JSON.stringify({
          kind: 'stage_context_blocker',
          question: `${code}: ${message}`,
          options: ['retry_stage', 'cancel'],
          stage_id: stageRun.stage_id,
          failure_code: error.failure_code,
        }),
        task_status: 'awaiting_human',
      } : { human_gate_json: stageRun.human_gate_json }),
      ledger_entries: [{
        task_id: task.task_id,
        stage_run_id: stageRun.stage_run_id,
        entry_kind: 'typed_blocker',
        owner_id: 'opl.runway',
        payload: {
          code,
          summary: message,
          retryable: true,
          next_safe_action: 'correct_package_and_retry',
        },
        created_at: nowIso(),
      }],
    });
  }

  #snapshotWorkspaceFiles(
    workspaceRoot: string,
    artifactDomain?: readonly string[] | null,
  ): WorkspaceSnapshot {
    const startedNs = BigInt(Date.now()) * 1_000_000n;
    const recentCutoffNs = startedNs - 2_000_000_000n;
    const files = new Map<string, WorkspaceFileSnapshot>();
    for (const { abs, rel } of workspaceSnapshotEntries(workspaceRoot, artifactDomain)) {
      try {
        const stat = fs.statSync(abs, { bigint: true });
        const { size, mtimeNs, ino } = stat;
        if (!stat.isFile() || size > MAX_WORKSPACE_SNAPSHOT_FILE_BYTES) continue;
        if (files.size >= this.#maxWorkspaceSnapshotFiles) {
          return { files, startedNs, truncated: true, artifactDomain };
        }
        // Only hash files touched near the snapshot window; older files are matched by (ino, size, mtimeNs).
        const sha256 = mtimeNs >= recentCutoffNs ? sha256Prefixed(fs.readFileSync(abs)) : undefined;
        files.set(rel, { ...(sha256 ? { sha256 } : {}), size, mtimeNs, ino });
      } catch {
        // Workspace files can disappear or become unreadable while scanning.
      }
    }
    return { files, startedNs, truncated: false, artifactDomain };
  }

  #diffWorkspaceFiles(
    workspaceRoot: string,
    attemptId: string,
    attemptStartedMs: number,
    baseline?: WorkspaceSnapshot | null,
    artifactDomain?: readonly string[] | null,
  ): Array<{ readonly path: string; readonly sha256: string }> {
    const effectiveDomain = artifactDomain !== undefined ? artifactDomain : baseline?.artifactDomain;
    const artifacts: Array<{ readonly path: string; readonly sha256: string }> = [];
    const cutoffMs = Number.isFinite(attemptStartedMs) ? attemptStartedMs - 1000 : 0;
    const reuseBeforeNs = baseline?.startedNs === undefined ? undefined : baseline.startedNs - 2_000_000_000n;
    let eligibleFiles = 0;
    for (const { abs, rel } of workspaceSnapshotEntries(workspaceRoot, effectiveDomain)) {
      try {
        const stat = fs.statSync(abs, { bigint: true });
        if (!stat.isFile() || stat.size > MAX_WORKSPACE_SNAPSHOT_FILE_BYTES) continue;
        eligibleFiles += 1;
        const before = baseline?.files.get(rel);
        // Without a digest, an older entry could have been outside the original hash budget.
        if (!before && (!baseline || baseline.truncated || eligibleFiles > this.#maxWorkspaceSnapshotFiles)
          && Number(stat.mtimeMs) < cutoffMs) continue;

        // Reuse the baseline metadata only when identity and timestamp match and predates the coarse clock tick window.
        if (reuseBeforeNs !== undefined && before && 'mtimeNs' in before
          && stat.mtimeNs < reuseBeforeNs && stat.mtimeNs === before.mtimeNs
          && stat.size === before.size && stat.ino === before.ino) continue;

        const sha256 = sha256Prefixed(fs.readFileSync(abs));
        if (sha256 !== before?.sha256) artifacts.push({ path: rel, sha256 });
      } catch {
        // Workspace files can disappear or become unreadable while scanning.
      }
    }
    if (baseline?.truncated || eligibleFiles > this.#maxWorkspaceSnapshotFiles) {
      process.emitWarning(
        'Attempt ' + attemptId + ' exceeded the workspace baseline hash budget of '
          + this.#maxWorkspaceSnapshotFiles + ' files. Entries without a baseline digest were checked by modification time.',
        { code: 'workspace_snapshot_truncated' },
      );
    }
    return artifacts;
  }

  #collectConfinedPaths(
    workspaceRoot: string,
    rawArtifacts: ReadonlyArray<{ readonly path: string; readonly sha256?: string }>,
  ): Set<string> {
    const paths = new Set<string>();
    for (const item of rawArtifacts) {
      try {
        const resolved = resolveConfinedReadPath(workspaceRoot, item.path);
        paths.add(resolved.normalizedRelPath);
      } catch {
        // Ignore invalid or vanished paths
      }
    }
    return paths;
  }

  #normalizeObservedArtifacts(
    workspaceRoot: string,
    rawArtifacts: ReadonlyArray<{ readonly path: string; readonly sha256?: string }>,
  ): Array<{ readonly path: string; readonly sha256: string }> {
    const verified: Array<{ readonly path: string; readonly sha256: string }> = [];
    const seen = new Set<string>();
    for (const item of rawArtifacts) {
      try {
        const resolved = resolveConfinedReadPath(workspaceRoot, item.path);
        if (!fs.statSync(resolved.resolvedPath).isFile()) continue;
        const bytes = fs.readFileSync(resolved.resolvedPath);
        const sha = sha256Prefixed(bytes);
        if (seen.has(resolved.normalizedRelPath)) continue;
        seen.add(resolved.normalizedRelPath);
        verified.push({ path: resolved.normalizedRelPath, sha256: sha });
      } catch {
        // Ignore unverified or missing paths outside workspace
      }
    }
    return verified;
  }

  #persistAttemptArtifacts(
    taskId: string,
    attemptId: string,
    workspaceRoot: string,
    artifacts: ExecutionOutcome['artifact_refs'],
    explicitPaths?: ReadonlySet<string>,
  ): readonly ArtifactRefPayload[] {
    const rootDir = this.#attemptArtifactDir;
    if (!rootDir || artifacts.length === 0) return artifacts;

    const attemptDir = `attempts/${attemptArtifactSegment(taskId)}/${attemptArtifactSegment(attemptId)}`;
    const persisted: ArtifactRefPayload[] = [];
    for (const artifact of artifacts) {
      const isExplicit = !explicitPaths || explicitPaths.has(artifact.path);
      let bytes: Buffer;
      try {
        const source = resolveConfinedReadPath(workspaceRoot, artifact.path);
        bytes = fs.readFileSync(source.resolvedPath);
        if (sha256Prefixed(bytes) !== artifact.sha256) {
          throw new Error('Workspace file changed during artifact capture.');
        }
      } catch (readError) {
        if (!isExplicit) {
          process.emitWarning(
            `Skipped swept workspace file '${artifact.path}' for Attempt '${attemptId}' due to concurrent modification during capture.`,
            { code: 'workspace_artifact_concurrent_write_skipped' },
          );
          continue;
        }
        const reason = readError instanceof Error ? readError.message : String(readError);
        throw new RunwayError(
          'ARTIFACT_SNAPSHOT_FAILED',
          `Could not preserve artifact '${artifact.path}' for Attempt '${attemptId}': ${reason}`,
          { task_id: taskId, attempt_id: attemptId, path: artifact.path },
          { cause: readError },
        );
      }

      const mirroredRef = `${attemptDir}/files/${artifact.path}`;
      const storedRef = mirroredRef.length <= MAX_LEDGER_REF_LENGTH && mirroredRef.trimEnd() === mirroredRef
        ? mirroredRef
        : `${attemptDir}/hashed/${sha256Prefixed(artifact.path).slice('sha256:'.length)}`;
      let tempPath: string | undefined;
      try {
        fs.mkdirSync(rootDir, { recursive: true, mode: 0o700 });
        const firstPass = resolveConfinedWritePath(rootDir, storedRef);
        fs.mkdirSync(path.dirname(firstPass.resolvedPath), { recursive: true, mode: 0o700 });
        const { resolvedPath } = resolveConfinedWritePath(rootDir, storedRef);
        tempPath = path.join(path.dirname(resolvedPath), newId('.snapshot'));
        fs.writeFileSync(tempPath, bytes, { flag: 'wx', mode: 0o600 });
        fs.renameSync(tempPath, resolvedPath);
      } catch (error) {
        if (tempPath) {
          try {
            fs.rmSync(tempPath, { force: true });
          } catch {
            // Preserve the snapshot failure if removing the temporary file also fails.
          }
        }
        const reason = error instanceof Error ? error.message : String(error);
        throw new RunwayError(
          'ARTIFACT_SNAPSHOT_FAILED',
          `Could not preserve artifact '${artifact.path}' for Attempt '${attemptId}': ${reason}`,
          { task_id: taskId, attempt_id: attemptId, path: artifact.path },
          { cause: error },
        );
      }
      persisted.push({ ...artifact, attempt_artifact_ref: storedRef });
    }
    return persisted;
  }

  #computeNextTaskStatusAfterStage(
    taskId: string,
    currentStageRunId: string,
    nextStageStatus: StageRunRow['status'],
  ): TaskStatus {
    if (nextStageStatus === 'human_gate') return 'awaiting_human';
    if (nextStageStatus === 'paused_by_human') return 'paused_by_human';
    if (nextStageStatus === 'failed') return 'failed';
    if (nextStageStatus === 'cancelled') return 'cancelled';
    if (nextStageStatus === 'completed') {
      const others = this.#store
        .listStageRuns(taskId)
        .filter((s) => s.stage_run_id !== currentStageRunId);
      const anyRemaining = others.some((s) => s.status !== 'completed');
      return anyRemaining ? 'active' : 'completed';
    }
    return 'active';
  }

  resolveReviewTarget(bundle: TaskBundle, stage: StageRunRow | undefined, role: AttemptRole, options: ExecuteStageOptions) {
    const requested = options.reviewed_attempt_id;
    if (role !== 'reviewer') {
      if (requested !== undefined) throw new RunwayError('INVALID_INPUT', 'Only Review can select a producer Attempt.');
      return;
    }
    const producers = bundle.attempts.filter((row) =>
      row.status === 'succeeded'
      && (row.role === 'producer' || row.role === 'repairer')
      && (stage?.status !== 'awaiting_review' || row.stage_run_id === stage.stage_run_id),
    );
    let target: (typeof producers)[number] | undefined;
    if (requested !== undefined) {
      const matched = producers.filter((row) => row.attempt_id === requested);
      if (matched.length !== 1) {
        throw new RunwayError(
          'INVALID_INPUT',
          'Review must identify one successful producer or repairer Attempt in this task.',
        );
      }
      target = matched[0];
    } else if (stage?.status === 'awaiting_review') {
      const sameStage = producers.filter((row) => row.stage_run_id === stage.stage_run_id);
      if (sameStage.length > 1) {
        throw new RunwayError(
          'INVALID_INPUT',
          'Review must identify one successful producer or repairer Attempt in this task.',
        );
      }
      target = sameStage[0];
    } else {
      const sameStage = stage ? producers.filter((row) => row.stage_run_id === stage.stage_run_id) : [];
      if (sameStage.length === 1) {
        target = sameStage[0];
      } else if (sameStage.length > 1) {
        target = [...sameStage].sort((a, b) => b.attempt_no - a.attempt_no)[0];
      } else {
        // Standalone cross-stage Review StageRun (e.g. MAS review_and_quality_gate): auto-bind latest succeeded upstream producer/repairer Attempt
        const seqByStageRunId = new Map(bundle.stage_runs.map((sr) => [sr.stage_run_id, sr.seq_no] as const));
        const maxSeqExclusive = stage ? stage.seq_no : Number.POSITIVE_INFINITY;
        const upstream = producers
          .filter((row) => (seqByStageRunId.get(row.stage_run_id) ?? Number.POSITIVE_INFINITY) < maxSeqExclusive)
          .sort((a, b) => {
            const seqDiff = (seqByStageRunId.get(b.stage_run_id) ?? 0) - (seqByStageRunId.get(a.stage_run_id) ?? 0);
            return seqDiff !== 0 ? seqDiff : b.attempt_no - a.attempt_no;
          });
        target = upstream[0];
      }
    }
    if (target?.executor_session_ref && target.executor_session_ref === options.resume_session_ref) {
      throw new RunwayError('INVALID_INPUT', 'Independent Review requires a separate executor session.');
    }
    return target;
  }

  #capabilityReviewContext(taskId: string, attemptId?: string): string {
    if (!attemptId) return 'Producer capability call receipts unavailable: no producer Attempt selected.';
    const calls = taskCapabilityCalls(this.#db, taskId, attemptId);
    if (calls.length === 0) return `Producer capability call receipts unavailable for Attempt ${attemptId}.`;
    const lines = [`Host-observed capability calls for producer Attempt ${attemptId}:`];
    for (const call of calls.slice(0, 32)) {
      // A conflict disqualifies all observations for this key, including the first.
      lines.push(JSON.stringify(call.status === 'observed' ? call : {
        call_id: call.call_id, call_id_source: call.call_id_source, status: 'conflict',
      }));
    }
    if (calls.length > 32) lines.push(`Showing 32 of ${calls.length} calls. Read the complete list with runway status for this task.`);
    lines.push('A null binding_digest means the capability supplied no binding digest. A conflict cannot establish a call binding.');
    return lines.join('\n');
  }

  async executeStage(
    stageRunId: string,
    options: ExecuteStageOptions = {},
  ): Promise<ExecuteStageResult> {
    const initialStage = this.#store.getStageRun(stageRunId);
    const taskBundle = this.#store.getTask(initialStage.task_id);
    if (taskBundle.task.status === 'paused_by_human' || initialStage.status === 'paused_by_human') {
      throw new RunwayError(
        'TASK_PAUSED_BY_HUMAN',
        `StageRun '${stageRunId}' is paused_by_human and cannot be executed.`,
        { task_id: taskBundle.task_id, stage_run_id: stageRunId },
      );
    }

    const adapter = this.#registry.get(initialStage.executor_id);
    const agentManifest = this.#resolveInstalledAgentManifest(taskBundle.task.agent_id);
    const activeManifestStage = agentManifest?.stages.find((s) => s.stage_id === initialStage.stage_id);
    const role: AttemptRole = options.role ?? activeManifestStage?.role ?? 'producer';
    const reviewTarget = this.resolveReviewTarget(taskBundle, initialStage, role, options);
    const reviewWriteDomain = normalizeArtifactDomain(
      options.review_write_domain !== undefined
        ? options.review_write_domain
        : activeManifestStage?.review_write_domain ?? null,
    );
    const sandboxMode: SandboxMode =
      options.sandbox_mode
      ?? activeManifestStage?.sandbox_mode
      ?? (role === 'reviewer'
        ? (reviewWriteDomain && reviewWriteDomain.length > 0 ? 'workspace-write' : 'read-only')
        : 'workspace-write');
    const rawArtifactDomain =
      options.artifact_domain !== undefined
        ? options.artifact_domain
        : Array.isArray(options.metadata?.artifact_domain)
          ? (options.metadata.artifact_domain as readonly string[])
          : taskBundle.task.artifact_domain;
    const artifactDomain = normalizeArtifactDomain(rawArtifactDomain);

    if (this.#workspaceService.listSnapshots({ stage_run_id: initialStage.stage_run_id }).length === 0) {
      try {
        const activeSources = this.#workspaceService
          .listSources(taskBundle.task.workspace_id)
          .filter((s) => s.status === 'active' && fs.existsSync(s.root_path));
        if (activeSources.length > 0) {
          this.#workspaceService.createSnapshot({
            workspace_id: taskBundle.task.workspace_id,
            stage_run_id: initialStage.stage_run_id,
          });
        }
      } catch {
        // Best-effort snapshot freeze before stage execution
      }
    }

    let packet: StageHandoffPacket;
    let prompt: string;
    try {
      packet = await this.buildStageHandoffPacket(taskBundle.task, initialStage);
      prompt = this.formatStageHandoffPrompt(taskBundle.task, initialStage, packet, options.prompt_override);
      if (role === 'reviewer') {
        prompt += '\n' + this.#capabilityReviewContext(taskBundle.task_id, reviewTarget?.attempt_id);
        if (reviewWriteDomain && reviewWriteDomain.length > 0 && sandboxMode !== 'read-only') {
          prompt += `\nReview write boundary: only [${reviewWriteDomain.join(', ')}] may be written; all upstream workspace files are read-only.`;
        }
      }
      if (packet.stage_context) {
        validateStagePromptTransport(initialStage.executor_id, prompt);
      }
    } catch (error) {
      if (!(error instanceof StageContextError)) throw error;
      const isAwaitingReview = initialStage.status === 'awaiting_review' && role === 'reviewer';
      if (taskBundle.task.status === 'active'
        && (initialStage.status === 'queued' || initialStage.status === 'repair_required' || isAwaitingReview)) {
        this.#recordStageContextBlocker(taskBundle.task, initialStage, error);
      }
      throw new RunwayError('STAGE_CONTEXT_INVALID', error.message, {
        ...error.details,
        failure_code: error.failure_code,
        task_id: taskBundle.task_id,
        stage_run_id: initialStage.stage_run_id,
        stage_id: initialStage.stage_id,
      });
    }
    const created = this.#store.createAttempt({
      stage_run_id: initialStage.stage_run_id,
      expected_stage_revision: initialStage.revision,
      reviewed_attempt_id: reviewTarget?.attempt_id,
      resume_session_ref: options.resume_session_ref,
      role,
      executor_id: initialStage.executor_id,
      lease_expires_at: this.#leaseManager.nextLeaseExpiryIso(),
    });

    const attempt = created.attempt;
    const runningStage = created.stage_run;
    const controller = new AbortController();
    const handle = this.#leaseManager.register({
      attemptId: attempt.attempt_id,
      stageRunId: runningStage.stage_run_id,
      taskId: taskBundle.task_id,
      executorId: initialStage.executor_id,
      controller,
    });

    const observedArtifacts: Array<{ readonly path: string; readonly sha256?: string }> = [];
    const enforceReviewerReadOnlyOutsideDomain =
      role === 'reviewer'
      && sandboxMode !== 'read-only'
      && reviewWriteDomain !== null
      && reviewWriteDomain.length > 0;
    const effectiveDiffDomain = enforceReviewerReadOnlyOutsideDomain ? reviewWriteDomain : artifactDomain;
    const preWorkspaceFiles =
      sandboxMode !== 'read-only' ? this.#snapshotWorkspaceFiles(packet.workspace_root, effectiveDiffDomain) : null;
    if (preWorkspaceFiles) {
      this.#persistPreSnapshot(attempt.attempt_id, preWorkspaceFiles);
    }
    const skillDirs = [...new Set([...packet.skill_dirs, ...(options.extra_skill_dirs ?? [])])];
    const mcpServers = [...packet.mcp_servers, ...(options.extra_mcp_servers ?? [])];

    const metadata = packet.stage_context && initialStage.executor_id === 'codex'
      ? { ...options.metadata, prompt_via_stdin: true }
      : options.metadata;

    const req: StageExecutionRequest = {
      attempt_id: attempt.attempt_id,
      task_id: taskBundle.task_id,
      stage_run_id: runningStage.stage_run_id,
      stage_id: runningStage.stage_id,
      role,
      workspace_root: packet.workspace_root,
      sandbox_mode: sandboxMode,
      model_id: options.model_id ?? runningStage.model_id ?? undefined,
      ...(options.reasoning_effort ? { reasoning_effort: options.reasoning_effort } : {}),
      prompt,
      knowledge_snapshot_refs: packet.knowledge_snapshot_refs,
      skill_dirs: skillDirs,
      mcp_servers: mcpServers,
      ...(options.resume_session_ref ? { resume_session_ref: options.resume_session_ref } : {}),
      ...(options.timeout_ms !== undefined ? { timeout_ms: options.timeout_ms } : {}),
      ...(options.json_schema !== undefined ? { json_schema: options.json_schema } : {}),
      ...(metadata ? { metadata } : {}),
    };

    const emit = (ev: ExecutorEvent): void => {
      if (ev.kind === 'session_bound') {
        try {
          this.#leaseManager.updateSessionBinding(attempt.attempt_id, {
            sessionRef: ev.session_ref,
            localPid: ev.local_pid,
          });
        } catch {
          // Best-effort binding
        }
      } else if (ev.kind === 'capability_call_receipt') {
        recordCapabilityCall(this.#db, attempt.attempt_id, ev);
        return;
      } else if (ev.kind === 'artifact_observed') {
        observedArtifacts.push({ path: ev.path, sha256: ev.sha256 });
      }
      this.#onRunwayChanged?.({
        kind: 'executor_event',
        task_id: taskBundle.task_id,
        stage_run_id: runningStage.stage_run_id,
        attempt_id: attempt.attempt_id,
        event: ev,
      });
    };

    let outcome: ExecutionOutcome;
    try {
      const execute = (request: StageExecutionRequest) => adapter.execute(request, emit, handle.controller.signal);
      outcome = enforceReviewerReadOnlyOutsideDomain
        ? await executeScopedReview(req, reviewWriteDomain!, execute, () =>
          !handle.controller.signal.aborted && this.#store.getStageRun(runningStage.stage_run_id).revision === runningStage.revision)
        : await execute(req);
    } catch (error) {
      outcome = {
        status: 'failed',
        artifact_refs: [],
        error: {
          code: 'EXECUTOR_THREW',
          message: error instanceof Error ? error.message : String(error),
          retryable: true,
        },
      };
    } finally {
      this.#leaseManager.unregister(attempt.attempt_id);
    }

    const latestStage = this.#store.getStageRun(runningStage.stage_run_id);
    const latestTask = this.#store.getTask(taskBundle.task_id).task;
    const usageJson = outcome.usage ? JSON.stringify(outcome.usage) : undefined;

    // Preserve pause/cancel sovereignty if task/stage transitioned concurrently while attempt was aborting
    if (
      latestStage.status === 'paused_by_human'
      || latestTask.status === 'paused_by_human'
      || latestStage.status === 'cancelled'
      || latestTask.status === 'cancelled'
    ) {
      const commitRes = this.#store.commitStageTransitionAtomic({
        stage_run_id: latestStage.stage_run_id,
        expected_revision: latestStage.revision,
        next_stage_status: latestStage.status,
        attempt_update: {
          attempt_id: attempt.attempt_id,
          status: latestStage.status === 'cancelled' ? 'cancelled' : 'interrupted',
          usage_json: usageJson,
          error_json: JSON.stringify({
            code: latestStage.status === 'cancelled' ? 'cancelled_by_human' : 'paused_by_human_preserved',
          }),
        },
        ledger_entries: [],
      });
      this.#removePreSnapshot(attempt.attempt_id);
      return {
        attempt_id: attempt.attempt_id,
        stage_run: commitRes.stage_run,
        task: commitRes.task,
        outcome,
        ledger_entries: commitRes.ledger_entries,
      };
    }

    const diffArtifacts = preWorkspaceFiles && outcome.status === 'succeeded'
      ? this.#diffWorkspaceFiles(
          packet.workspace_root, attempt.attempt_id, Date.parse(attempt.started_at), preWorkspaceFiles, effectiveDiffDomain,
        )
      : [];

    const rawCandidateArtifacts = [
      ...outcome.artifact_refs,
      ...observedArtifacts,
      ...diffArtifacts,
    ].filter((item) => !enforceReviewerReadOnlyOutsideDomain || isWithinWriteDomain(item.path, reviewWriteDomain!));
    const explicitArtifactPaths = this.#collectConfinedPaths(
      packet.workspace_root,
      [...outcome.artifact_refs, ...observedArtifacts].filter(
        (item) => !enforceReviewerReadOnlyOutsideDomain || isWithinWriteDomain(item.path, reviewWriteDomain!),
      ),
    );
    const verifiedArtifacts = this.#normalizeObservedArtifacts(packet.workspace_root, rawCandidateArtifacts);
    return this.#commitAttemptOutcome({
      taskBundle, latestStage, attempt, role, options, packet, outcome, verifiedArtifacts, explicitArtifactPaths,
    });
  }

  #commitAttemptOutcome(input: {
    taskBundle: TaskBundle;
    latestStage: StageRunRow;
    attempt: { attempt_id: string };
    role: AttemptRole;
    options: ExecuteStageOptions;
    packet: Pick<StageHandoffPacket, 'workspace_root' | 'prior_artifacts' | 'prior_timeline'>;
    outcome: ExecutionOutcome;
    verifiedArtifacts: Array<{ path: string; sha256: string }>;
    explicitArtifactPaths: ReadonlySet<string>;
    reconciled?: boolean;
  }): ExecuteStageResult {
    const { taskBundle, latestStage, attempt, role, options, packet, explicitArtifactPaths } = input;
    let { verifiedArtifacts, outcome } = input;
    const ownerId = taskBundle.task.agent_id ?? 'opl.runway';
    const agentManifest = this.#resolveInstalledAgentManifest(taskBundle.task.agent_id);
    const activeManifestStage = agentManifest?.stages.find(s => s.stage_id === latestStage.stage_id);
    const ts = nowIso();
    const usageJson = outcome.usage ? JSON.stringify(outcome.usage) : undefined;

    let artifactPayloads: readonly ArtifactRefPayload[] = verifiedArtifacts;
    let snapshotError: { code: string; message: string } | undefined;
    if (outcome.status === 'succeeded' || outcome.status === 'human_gate') {
      try {
        artifactPayloads = this.#persistAttemptArtifacts(
          taskBundle.task_id,
          attempt.attempt_id,
          packet.workspace_root,
          verifiedArtifacts,
          explicitArtifactPaths,
        );
      } catch (error) {
        if (!(error instanceof RunwayError) || error.code !== 'ARTIFACT_SNAPSHOT_FAILED') throw error;
        snapshotError = {
          code: error.code,
          message: sanitizeLedgerSummary(error.message, 'Could not preserve Attempt artifacts.'),
        };
        outcome = {
          ...outcome,
          status: 'failed',
          human_gate: undefined,
          error: { ...snapshotError, retryable: true },
        };
        artifactPayloads = [];
      }
    }

    const domainOutcome =
      outcome.status === 'succeeded'
        ? extractDomainStageOutcome(outcome, packet.workspace_root, verifiedArtifacts)
        : null;

    const ledgerInputs: AppendLedgerEntryInput[] = [];
    for (const payload of artifactPayloads) {
      ledgerInputs.push({
        task_id: taskBundle.task_id,
        stage_run_id: latestStage.stage_run_id,
        attempt_id: attempt.attempt_id,
        entry_kind: 'artifact_ref',
        owner_id: ownerId,
        payload,
        created_at: ts,
      });
    }

    // Handle decisive domain route_back / jump / repeat before terminalizing the stage
    if (outcome.status === 'succeeded' && domainOutcome) {
      const routeDecision = domainOutcome.route_decision;
      const wantsRouteBack =
        domainOutcome.status === 'route_back'
        || (routeDecision
          && (routeDecision.decision_kind === 'route_back'
            || routeDecision.decision_kind === 'jump'
            || routeDecision.decision_kind === 'repeat'));
      const repairerForbiddenDecisive =
        role === 'repairer' && agentManifest?.progressFirstPolicy?.repairer_can_be_decisive_attempt === false;

      if (wantsRouteBack && !repairerForbiddenDecisive) {
        const targetStageId =
          routeDecision?.target_stage_id?.trim()
          || (routeDecision?.decision_kind === 'repeat' ? latestStage.stage_id : '');
        const currentTaskStages = this.#store.listStageRuns(taskBundle.task_id);
        const targetDeclared =
          Boolean(targetStageId)
          && (currentTaskStages.some((s) => s.stage_id === targetStageId)
            || Boolean(agentManifest?.stages.some((s) => s.stage_id === targetStageId)));

        const backwardDisabled = agentManifest?.progressFirstPolicy?.codex_may_advance_skip_repeat_reverse_or_route_back === false;
        const reviewerStageIds = (agentManifest?.stages ?? [])
          .filter((s) => s.role === 'reviewer')
          .map((s) => s.stage_id);
        const reviewerStageIdSet = new Set(reviewerStageIds);
        const targetExistingStage = currentTaskStages.find((s) => s.stage_id === targetStageId);
        const forwardJumpBlockedStage =
          targetExistingStage && targetExistingStage.seq_no > latestStage.seq_no
            ? currentTaskStages.find(
                (s) =>
                  s.seq_no >= latestStage.seq_no
                  && s.seq_no < targetExistingStage.seq_no
                  && (s.status === 'human_gate' || s.human_gate_json !== null || reviewerStageIdSet.has(s.stage_id)),
              )
            : undefined;
        if (!targetDeclared || backwardDisabled || forwardJumpBlockedStage) {
          const invalidTargetMsg = sanitizeLedgerSummary(
            forwardJumpBlockedStage
              ? `Forward jump from '${latestStage.stage_id}' to '${targetStageId}' cannot bypass human_gate or reviewer stage '${forwardJumpBlockedStage.stage_id}'.`
              : backwardDisabled ? 'The declared routing policy does not permit this revision.'
              : `Route-back requested unknown target stage '${targetStageId || '(missing)'}' from '${latestStage.stage_id}'.`,
            'Invalid route-back target stage.',
          );
          ledgerInputs.push({
            task_id: taskBundle.task_id,
            stage_run_id: latestStage.stage_run_id,
            attempt_id: attempt.attempt_id,
            entry_kind: 'typed_blocker',
            owner_id: 'opl.runway',
            payload: {
              code: 'invalid_route_back_target',
              summary: invalidTargetMsg,
              retryable: true,
            },
            created_at: ts,
          });
          const gatedInvalid = this.#store.commitStageTransitionAtomic({
            stage_run_id: latestStage.stage_run_id,
            expected_revision: latestStage.revision,
            next_stage_status: 'human_gate',
            human_gate_json: JSON.stringify({
              kind: 'invalid_route_back_target',
              question: invalidTargetMsg,
              options: ['retry_stage', 'cancel'],
            }),
            task_status: 'awaiting_human',
            attempt_update: {
              attempt_id: attempt.attempt_id,
              status: 'succeeded',
              usage_json: usageJson,
              error_json: null,
            },
            ledger_entries: ledgerInputs,
          });
          this.#removePreSnapshot(attempt.attempt_id);
          return {
            attempt_id: attempt.attempt_id,
            stage_run: gatedInvalid.stage_run,
            task: gatedInvalid.task,
            outcome: { ...outcome, artifact_refs: verifiedArtifacts },
            ledger_entries: gatedInvalid.ledger_entries,
          };
        }

        const priorRouteBackCount = countRouteBackEntries(this.#db, taskBundle.task_id);
        const maxRouteBacks =
          options.max_route_back_rounds
          ?? agentManifest?.progressFirstPolicy?.max_route_back_rounds
          ?? this.#defaultMaxRouteBackRounds;

        if (priorRouteBackCount < maxRouteBacks) {
          const rbSummary = sanitizeLedgerSummary(
            routeDecision?.summary ?? domainOutcome.summary ?? routeDecision?.reason,
            `Stage '${latestStage.stage_id}' routed back to '${targetStageId}'.`,
          );
          const evidenceRefs = sanitizeSafeLedgerRefs([
            ...(routeDecision?.evidence_refs ?? []),
            ...artifactPayloads.map((a) => a.path),
          ]);
          const findingRefs = sanitizeSafeLedgerRefs(routeDecision?.finding_refs ?? []);

          if (role === 'reviewer') {
            ledgerInputs.push({
              task_id: taskBundle.task_id,
              stage_run_id: latestStage.stage_run_id,
              attempt_id: attempt.attempt_id,
              entry_kind: 'review_verdict',
              owner_id: ownerId,
              payload: {
                verdict: 'repair_required',
                reviewer_role: 'reviewer',
                ...(findingRefs.length > 0 ? { finding_refs: findingRefs } : {}),
                ...(evidenceRefs.length > 0 ? { reviewed_artifact_refs: evidenceRefs } : {}),
                summary: rbSummary,
              },
              created_at: ts,
            });
          }

          ledgerInputs.push({
            task_id: taskBundle.task_id,
            stage_run_id: latestStage.stage_run_id,
            attempt_id: attempt.attempt_id,
            entry_kind: 'failed_path_note',
            owner_id: ownerId,
            payload: {
              code: 'stage_route_back',
              from_stage_id: latestStage.stage_id,
              target_stage_id: targetStageId,
              round: priorRouteBackCount + 1,
              max_rounds: maxRouteBacks,
              ...(evidenceRefs.length > 0 ? { artifact_refs: evidenceRefs } : {}),
              summary: rbSummary,
            },
            created_at: ts,
          });

          const explicitDebts = domainOutcome.quality_debts ?? [];
          if (explicitDebts.length > 0) {
            for (const debt of explicitDebts) {
              ledgerInputs.push({
                task_id: taskBundle.task_id,
                stage_run_id: latestStage.stage_run_id,
                attempt_id: attempt.attempt_id,
                entry_kind: 'quality_debt',
                owner_id: ownerId,
                payload: {
                  ...(debt.debt_id ? { debt_id: sanitizeLedgerCode(debt.debt_id, 'route_back_debt') } : {}),
                  code: sanitizeLedgerCode(debt.code, 'route_back_repair_required'),
                  summary: sanitizeLedgerSummary(debt.summary, rbSummary),
                  severity: debt.severity ?? 'high',
                  blocks_submission: debt.blocks_submission ?? true,
                  stage_id: targetStageId,
                  ...(debt.evidence_refs && debt.evidence_refs.length > 0 ? { evidence_refs: debt.evidence_refs } : {}),
                  ...(debt.finding_ref ? { finding_ref: debt.finding_ref } : {}),
                },
                created_at: ts,
              });
            }
          } else {
            ledgerInputs.push({
              task_id: taskBundle.task_id,
              stage_run_id: latestStage.stage_run_id,
              attempt_id: attempt.attempt_id,
              entry_kind: 'quality_debt',
              owner_id: ownerId,
              payload: {
                debt_id: `rb-${attemptArtifactSegment(targetStageId)}-r${priorRouteBackCount + 1}`,
                code: sanitizeLedgerCode(routeDecision?.reason, 'route_back_repair_required'),
                summary: rbSummary,
                severity: 'high',
                blocks_submission: true,
                stage_id: targetStageId,
                ...(evidenceRefs.length > 0 ? { evidence_refs: evidenceRefs } : {}),
              },
              created_at: ts,
            });
          }

          const routed = this.#store.commitStageRouteBackAtomic({
            stage_run_id: latestStage.stage_run_id,
            expected_revision: latestStage.revision,
            target_stage_id: targetStageId,
            canonical_stages: agentManifest?.stages.map((st) => ({
              stage_id: st.stage_id,
              executor_id: st.executor_id ?? latestStage.executor_id,
              model_id: st.model_id ?? null,
            })),
            reviewer_stage_ids: reviewerStageIds,
            max_route_back_rounds: maxRouteBacks,
            attempt_update: {
              attempt_id: attempt.attempt_id,
              status: 'succeeded',
              usage_json: usageJson,
              error_json: null,
            },
            ledger_entries: ledgerInputs,
          });
          this.#removePreSnapshot(attempt.attempt_id);
          return {
            attempt_id: attempt.attempt_id,
            stage_run: routed.stage_run,
            task: routed.task,
            outcome: { ...outcome, artifact_refs: verifiedArtifacts },
            ledger_entries: routed.ledger_entries,
          };
        }
      }
    }

    let nextStageStatus: StageRunRow['status'];
    let humanGateJson: string | null | undefined;
    let attemptStatus: 'succeeded' | 'failed' | 'interrupted' | 'cancelled' | 'timed_out';

    if (outcome.status === 'succeeded') {
      attemptStatus = 'succeeded';
      const domainStatus = domainOutcome?.status;
      const routeDecision = domainOutcome?.route_decision;
      const routeBackBudgetExhausted =
        Boolean(
          domainStatus === 'route_back'
          || (routeDecision
            && (routeDecision.decision_kind === 'route_back'
              || routeDecision.decision_kind === 'jump'
              || routeDecision.decision_kind === 'repeat')),
        )
        && !(role === 'repairer' && agentManifest?.progressFirstPolicy?.repairer_can_be_decisive_attempt === false);

      const requiresDeliverable =
        domainStatus === 'no_output'
        || options.require_deliverable_artifact === true
        || (options.require_deliverable_artifact !== false
          && activeManifestStage?.has_deliverable_contract === true
          && (role === 'producer' || role === 'repairer'));
      const hasValidCurrentnessProof =
        domainStatus === 'no_op_with_currentness_proof'
        && (domainOutcome?.currentness_proof_refs ?? []).some((ref) => {
          try {
            return fs.statSync(resolveConfinedReadPath(packet.workspace_root, ref).resolvedPath).isFile();
          } catch {
            return false;
          }
        });

      if (domainStatus === 'human_gate' || domainStatus === 'typed_blocker') {
        nextStageStatus = 'human_gate';
        const blockerCode = sanitizeLedgerCode(
          domainOutcome?.blocker_code,
          domainStatus === 'human_gate' ? 'human_gate_requested' : 'domain_typed_blocker',
        );
        const blockerQuestion = sanitizeLedgerSummary(
          domainOutcome?.human_gate?.question ?? domainOutcome?.summary,
          `Stage '${latestStage.stage_id}' reported ${domainStatus}.`,
        );
        humanGateJson = JSON.stringify({
          kind: domainStatus,
          code: blockerCode,
          question: blockerQuestion,
          options: domainOutcome?.human_gate?.options ?? ['approve', 'retry_stage', 'cancel'],
          ...(domainOutcome?.human_gate?.context_refs ? { context_refs: domainOutcome.human_gate.context_refs } : {}),
        });
        ledgerInputs.push({
          task_id: taskBundle.task_id,
          stage_run_id: latestStage.stage_run_id,
          attempt_id: attempt.attempt_id,
          entry_kind: 'typed_blocker',
          owner_id: ownerId,
          payload: {
            code: blockerCode,
            summary: blockerQuestion,
            retryable: true,
          },
          created_at: ts,
        });
      } else if (requiresDeliverable && artifactPayloads.length === 0 && !hasValidCurrentnessProof) {
        nextStageStatus = 'human_gate';
        const zeroSummary = sanitizeLedgerSummary(
          domainOutcome?.summary ?? outcome.summary_text,
          `Stage '${latestStage.stage_id}' exited without producing any consumable deliverable artifact.`,
        );
        const diag = this.#materializeNoOutputDiagnostic(packet.workspace_root, {
          task_id: taskBundle.task_id,
          stage_run_id: latestStage.stage_run_id,
          stage_id: latestStage.stage_id,
          attempt_id: attempt.attempt_id,
          executor_id: latestStage.executor_id,
          role,
          summary_preview: zeroSummary,
          created_at: ts,
        });
        if (diag) {
          try {
            const persistedDiag = this.#persistAttemptArtifacts(
              taskBundle.task_id,
              attempt.attempt_id,
              packet.workspace_root,
              [diag],
              new Set([diag.path]),
            );
            for (const diagPayload of persistedDiag) {
              ledgerInputs.push({
                task_id: taskBundle.task_id,
                stage_run_id: latestStage.stage_run_id,
                attempt_id: attempt.attempt_id,
                entry_kind: 'artifact_ref',
                owner_id: 'opl.runway',
                payload: { ...diagPayload, role: 'no_output_diagnostic' },
                created_at: ts,
              });
            }
            artifactPayloads = persistedDiag;
            verifiedArtifacts = [diag];
          } catch {
            // Diagnostic snapshot failure still blocks stage completion cleanly
          }
        }
        humanGateJson = JSON.stringify({
          kind: 'zero_deliverable_blocker',
          code: 'zero_deliverable_output',
          stage_id: latestStage.stage_id,
          ...(diag ? { diagnostic_ref: diag.path } : {}),
          question: `zero_deliverable_output: Stage '${latestStage.stage_id}' produced no deliverable artifacts.`,
          options: ['retry_stage', 'approve', 'cancel'],
        });
        ledgerInputs.push({
          task_id: taskBundle.task_id,
          stage_run_id: latestStage.stage_run_id,
          attempt_id: attempt.attempt_id,
          entry_kind: 'failed_path_note',
          owner_id: 'opl.runway',
          payload: {
            code: 'zero_deliverable_output',
            stage_id: latestStage.stage_id,
            executor_id: latestStage.executor_id,
            ...(diag ? { failed_path_ref: diag.path } : {}),
            summary: zeroSummary,
          },
          created_at: ts,
        });
        ledgerInputs.push({
          task_id: taskBundle.task_id,
          stage_run_id: latestStage.stage_run_id,
          attempt_id: attempt.attempt_id,
          entry_kind: 'typed_blocker',
          owner_id: 'opl.runway',
          payload: {
            code: 'zero_deliverable_output',
            summary: `Stage '${latestStage.stage_id}' completed process execution without producing any deliverable artifact.`,
            retryable: true,
            next_safe_action: 'inspect_diagnostic_and_retry',
            ...(diag ? { typed_blocker_ref: diag.path } : {}),
          },
          created_at: ts,
        });
      } else if (routeBackBudgetExhausted && artifactPayloads.length === 0 && packet.prior_artifacts.length === 0) {
        nextStageStatus = 'human_gate';
        const exhaustedMsg = `Route-back quality budget exhausted on '${latestStage.stage_id}' with zero consumable artifacts.`;
        humanGateJson = JSON.stringify({
          kind: 'route_back_budget_exhausted',
          question: exhaustedMsg,
          options: ['retry_stage', 'cancel'],
        });
        ledgerInputs.push({
          task_id: taskBundle.task_id,
          stage_run_id: latestStage.stage_run_id,
          attempt_id: attempt.attempt_id,
          entry_kind: 'typed_blocker',
          owner_id: 'opl.runway',
          payload: {
            code: 'route_back_budget_exhausted_no_artifact',
            summary: exhaustedMsg,
            retryable: true,
          },
          created_at: ts,
        });
      } else {
        nextStageStatus = options.complete_stage_status ?? 'completed';
        const recordedDebts = [...(domainOutcome?.quality_debts ?? [])];
        if (routeBackBudgetExhausted) {
          recordedDebts.push({
            debt_id: `rb-exhausted-${attemptArtifactSegment(latestStage.stage_id)}`,
            code: 'route_back_budget_exhausted',
            summary: sanitizeLedgerSummary(
              routeDecision?.summary ?? domainOutcome?.summary,
              `Route-back budget exhausted at '${latestStage.stage_id}'; advancing with quality debt blocking ready claims.`,
            ),
            severity: 'high',
            blocks_submission: true,
          });
        }
        if (
          role === 'repairer'
          && agentManifest?.progressFirstPolicy?.repairer_can_be_decisive_attempt === false
          && (domainStatus === 'route_back' || domainOutcome?.route_decision)
        ) {
          recordedDebts.push({
            code: 'non_decisive_repairer_route_request',
            summary: 'Repairer requested route change; preserved as quality debt for decisive review.',
            severity: 'medium',
            blocks_submission: true,
          });
        }
        for (const debt of recordedDebts) {
          ledgerInputs.push({
            task_id: taskBundle.task_id,
            stage_run_id: latestStage.stage_run_id,
            attempt_id: attempt.attempt_id,
            entry_kind: 'quality_debt',
            owner_id: ownerId,
            payload: {
              ...(debt.debt_id ? { debt_id: sanitizeLedgerCode(debt.debt_id, 'quality_debt') } : {}),
              code: sanitizeLedgerCode(debt.code, 'domain_quality_debt'),
              ...(debt.summary ? { summary: sanitizeLedgerSummary(debt.summary, 'Open quality debt') } : {}),
              ...(debt.severity ? { severity: debt.severity } : {}),
              blocks_submission: debt.blocks_submission ?? true,
              stage_id: latestStage.stage_id,
              ...(debt.evidence_refs && debt.evidence_refs.length > 0 ? { evidence_refs: debt.evidence_refs } : {}),
              ...(debt.finding_ref ? { finding_ref: debt.finding_ref } : {}),
            },
            created_at: ts,
          });
        }

        const hasQualityDebt =
          recordedDebts.length > 0 || domainStatus === 'completed_with_quality_debt';
        const effectiveVerdict =
          domainOutcome?.review_verdict
          ?? (role === 'reviewer' && hasQualityDebt ? 'quality_debt' : undefined);
        if (role === 'reviewer' && effectiveVerdict) {
          const reviewedRefs = packet.prior_artifacts.slice(-16).map((a) => a.payload.path);
          const reviewedHashes = packet.prior_artifacts
            .slice(-16)
            .map((a) => a.payload.sha256)
            .filter((h): h is string => typeof h === 'string' && h.length > 0);
          ledgerInputs.push({
            task_id: taskBundle.task_id,
            stage_run_id: latestStage.stage_run_id,
            attempt_id: attempt.attempt_id,
            entry_kind: 'review_verdict',
            owner_id: ownerId,
            payload: {
              verdict: effectiveVerdict,
              reviewer_role: 'reviewer',
              ...(reviewedRefs.length > 0 ? { reviewed_artifact_refs: reviewedRefs } : {}),
              ...(reviewedHashes.length > 0 ? { verified_hashes: reviewedHashes } : {}),
              ...(domainOutcome?.summary ? { summary: sanitizeLedgerSummary(domainOutcome.summary, 'Review completed') } : {}),
            },
            created_at: ts,
          });
        }

        const domainAccepted =
          !hasQualityDebt
          && role === 'reviewer'
          && (effectiveVerdict === 'pass' || effectiveVerdict === 'approved');
        const completionState =
          nextStageStatus === 'awaiting_review'
            ? 'ready_for_review'
            : hasQualityDebt
              ? 'completed_with_quality_debt'
              : domainAccepted
                ? 'domain_accepted'
                : hasValidCurrentnessProof
                  ? 'no_op_currentness_verified'
                  : 'deliverable_produced';
        const receiptStatus =
          nextStageStatus === 'awaiting_review'
            ? 'ready_for_review'
            : hasQualityDebt
              ? 'completed_with_quality_debt'
              : input.reconciled ? 'completed_reconciled' : 'completed';
        const producedPaths = artifactPayloads.map((a) => a.path);
        const resolvesDebtIds = domainOutcome?.resolves_debt_ids ?? [];

        ledgerInputs.push({
          task_id: taskBundle.task_id,
          stage_run_id: latestStage.stage_run_id,
          attempt_id: attempt.attempt_id,
          entry_kind: 'owner_receipt',
          owner_id: ownerId,
          payload: {
            status: receiptStatus,
            completion_state: completionState,
            domain_accepted: domainAccepted,
            delta_classification: role === 'reviewer' ? 'advisory_delta' : 'deliverable_progress_delta',
            stage_id: latestStage.stage_id,
            executor_id: latestStage.executor_id,
            ...(producedPaths.length > 0 ? { produced_refs: producedPaths } : {}),
            ...(resolvesDebtIds.length > 0 ? { resolves_debt_ids: resolvesDebtIds } : {}),
            ...(outcome.session_ref ? { session_ref: outcome.session_ref } : {}),
          },
          created_at: ts,
        });
      }
    } else if (outcome.status === 'human_gate') {
      nextStageStatus = 'human_gate';
      attemptStatus = 'succeeded';
      const sanitizedQuestion = sanitizeLedgerSummary(
        outcome.human_gate?.question,
        'Human gate requested by executor.',
      );
      humanGateJson = JSON.stringify({
        ...(outcome.human_gate ?? {}),
        question: sanitizedQuestion,
      });
      ledgerInputs.push({
        task_id: taskBundle.task_id,
        stage_run_id: latestStage.stage_run_id,
        attempt_id: attempt.attempt_id,
        entry_kind: 'typed_blocker',
        owner_id: 'opl.runway',
        payload: {
          code: 'human_gate_requested',
          summary: sanitizedQuestion,
          retryable: true,
        },
        created_at: ts,
      });
    } else if (outcome.status === 'cancelled') {
      nextStageStatus = 'cancelled';
      attemptStatus = 'cancelled';
      ledgerInputs.push({
        task_id: taskBundle.task_id,
        stage_run_id: latestStage.stage_run_id,
        attempt_id: attempt.attempt_id,
        entry_kind: 'human_decision',
        owner_id: 'opl.runway',
        payload: {
          decision: 'cancel',
          actor_id: 'opl.runway',
          reason: sanitizeLedgerSummary(outcome.error?.message, 'execution_cancelled'),
        },
        created_at: ts,
      });
    } else {
      nextStageStatus = 'human_gate';
      attemptStatus = outcome.status === 'timed_out' ? 'timed_out' : 'failed';
      const errCode = sanitizeLedgerCode(
        outcome.error?.code,
        outcome.status === 'timed_out' ? 'TIMED_OUT' : 'EXECUTOR_FAILED',
      );
      const errMsg = sanitizeLedgerSummary(outcome.error?.message, 'Stage execution failed.');
      humanGateJson = JSON.stringify({
        kind: input.reconciled ? 'restart_reconcile_blocker' : 'execution_blocker',
        question: sanitizeLedgerSummary(`${errCode}: ${errMsg}`, errCode),
        options: ['retry_stage', 'cancel'],
      });
      if (errCode === 'REVIEWER_MUTATED_UPSTREAM_ARTIFACT') {
        ledgerInputs.push({
          task_id: taskBundle.task_id,
          stage_run_id: latestStage.stage_run_id,
          attempt_id: attempt.attempt_id,
          entry_kind: 'review_verdict',
          owner_id: 'opl.runway',
          payload: {
            verdict: 'hard_stop',
            reviewer_role: 'reviewer',
            hard_stop_class: 'authority_boundary_violation',
            summary: errMsg,
          },
          created_at: ts,
        });
      }
      ledgerInputs.push({
        task_id: taskBundle.task_id,
        stage_run_id: latestStage.stage_run_id,
        attempt_id: attempt.attempt_id,
        entry_kind: 'typed_blocker',
        owner_id: 'opl.runway',
        payload: {
          code: errCode,
          summary: errMsg,
          retryable: outcome.error?.retryable ?? true,
        },
        created_at: ts,
      });
      if (!input.reconciled) ledgerInputs.push({
        task_id: taskBundle.task_id,
        stage_run_id: latestStage.stage_run_id,
        attempt_id: attempt.attempt_id,
        entry_kind: 'failed_path_note',
        owner_id: 'opl.runway',
        payload: {
          stage_id: latestStage.stage_id,
          executor_id: latestStage.executor_id,
          error_code: errCode,
          summary: errMsg,
        },
        created_at: ts,
      });
    }

    const nextTaskStatus = this.#computeNextTaskStatusAfterStage(
      taskBundle.task_id,
      latestStage.stage_run_id,
      nextStageStatus,
    );

    const committed = this.#store.commitStageTransitionAtomic({
      stage_run_id: latestStage.stage_run_id,
      expected_revision: latestStage.revision,
      next_stage_status: nextStageStatus,
      human_gate_json: humanGateJson,
      task_status: nextTaskStatus,
      attempt_update: {
        attempt_id: attempt.attempt_id,
        status: attemptStatus,
        usage_json: usageJson,
        error_json: outcome.error ? JSON.stringify(outcome.error) : null,
      },
      ledger_entries: ledgerInputs,
    });

    const persistedPathSet = new Set(artifactPayloads.map((item) => item.path));
    const finalOutcomeArtifacts = snapshotError
      ? []
      : (outcome.status === 'succeeded' || outcome.status === 'human_gate')
        ? verifiedArtifacts.filter((item) => persistedPathSet.has(item.path))
        : verifiedArtifacts;
    this.#removePreSnapshot(attempt.attempt_id);
    return {
      attempt_id: attempt.attempt_id,
      stage_run: committed.stage_run,
      task: committed.task,
      outcome: { ...outcome, artifact_refs: finalOutcomeArtifacts },
      ledger_entries: committed.ledger_entries,
    };
  }

  async runNextStage(
    taskId: string,
    options: ExecuteStageOptions = {},
  ): Promise<ExecuteStageResult | null> {
    const next = this.#store.claimNextQueuedStage(taskId);
    if (!next) return null;
    return await this.executeStage(next.stage_run_id, options);
  }

  async reconcileAttemptContext(
    ctx: RunningAttemptContext,
    options?: { readonly skipReattachStream?: boolean },
  ): Promise<'reattached' | 'harvested' | 'interrupted' | 'skipped_paused' | 'skipped_preserved'> {
    // Guardrail 2: ABSOLUTE paused_by_human & human_gate/cancelled sovereignty!
    if (ctx.task_status === 'paused_by_human' || ctx.stage_status === 'paused_by_human') {
      this.#store.markAttemptInterrupted(ctx.attempt_id, 'paused_by_human_preserved', {
        task_id: ctx.task_id,
        stage_run_id: ctx.stage_run_id,
      });
      return 'skipped_paused';
    }

    if (
      ctx.stage_status === 'human_gate'
      || ctx.stage_status === 'cancelled'
      || ctx.task_status === 'cancelled'
    ) {
      this.#store.markAttemptInterrupted(ctx.attempt_id, 'stage_state_preserved', {
        stage_status: ctx.stage_status,
        task_status: ctx.task_status,
      });
      return 'skipped_preserved';
    }

    const adapter = this.#registry.getOptional(ctx.executor_id);
    let recState: 'still_running' | 'completed' | 'failed' | 'lost' = 'lost';
    let recOutcome: ExecutionOutcome | undefined;
    let reattachFn: (() => AsyncIterable<ExecutorEvent>) | undefined;

    if (adapter) {
      try {
        const res = await adapter.reconcile({
          attempt_id: ctx.attempt_id,
          session_ref: ctx.executor_session_ref ?? undefined,
          local_pid: ctx.local_pid ?? undefined,
          workspace_root: ctx.workspace_root,
        });
        recState = res.state;
        recOutcome = res.outcome;
        reattachFn = res.reattach;
      } catch (error) {
        recState = 'failed';
        recOutcome = {
          status: 'failed',
          artifact_refs: [],
          error: {
            code: 'RECONCILE_ERROR',
            message: error instanceof Error ? error.message : String(error),
            retryable: true,
          },
        };
      }
    } else if (ctx.local_pid && isProcessAlive(ctx.local_pid)) {
      recState = 'still_running';
    }

    const preservedAfterReconcile = this.#preserveConcurrentStageSovereignty(ctx);
    if (preservedAfterReconcile) {
      this.#removePreSnapshot(ctx.attempt_id);
      return preservedAfterReconcile;
    }

    if (recState === 'still_running') {
      if (reattachFn && !options?.skipReattachStream) {
        this.#store.renewAttemptLease(ctx.attempt_id, this.#leaseManager.nextLeaseExpiryIso(this.#now()));
        const handle = this.#leaseManager.register({
          attemptId: ctx.attempt_id,
          stageRunId: ctx.stage_run_id,
          taskId: ctx.task_id,
          executorId: ctx.executor_id,
          localPid: ctx.local_pid ?? undefined,
          sessionRef: ctx.executor_session_ref ?? undefined,
          hasInProcessRunner: false,
        });
        const observedArtifacts: Array<{ readonly path: string; readonly sha256?: string }> = [];
        const p = (async () => {
          try {
            for await (const ev of reattachFn()) {
              if (handle.detached || handle.controller.signal.aborted) break;
              if (ev.kind === 'capability_call_receipt') {
                recordCapabilityCall(this.#db, ctx.attempt_id, ev);
                continue;
              }
              if (ev.kind === 'artifact_observed') {
                observedArtifacts.push({ path: ev.path, sha256: ev.sha256 });
              } else if (ev.kind === 'session_bound') {
                try {
                  this.#leaseManager.updateSessionBinding(ctx.attempt_id, {
                    sessionRef: ev.session_ref,
                    localPid: ev.local_pid,
                  });
                } catch {
                  // Best-effort binding
                }
              }
              this.#onRunwayChanged?.({
                kind: 'executor_event',
                task_id: ctx.task_id,
                stage_run_id: ctx.stage_run_id,
                attempt_id: ctx.attempt_id,
                event: ev,
              });
            }
          } catch {
            // Fall through to post-stream reconciliation
          } finally {
            this.#leaseManager.unregister(ctx.attempt_id);
          }

          if (handle.detached) return;

          const latestCtx = this.#store
            .listRunningAttemptsWithContext()
            .find((r) => r.attempt_id === ctx.attempt_id);
          if (!latestCtx) return;

          if (handle.controller.signal.aborted) {
            if (
              latestCtx.task_status === 'paused_by_human'
              || latestCtx.stage_status === 'paused_by_human'
              || latestCtx.task_status === 'cancelled'
              || latestCtx.stage_status === 'cancelled'
            ) {
              await this.reconcileAttemptContext(latestCtx);
            }
            return;
          }

          await this.#settleReattachedAttempt(latestCtx, observedArtifacts);
        })();
        this.#reattachPromises.add(p);
        void p.finally(() => this.#reattachPromises.delete(p));
      } else if (ctx.local_pid && isProcessAlive(ctx.local_pid)) {
        this.#store.renewAttemptLease(ctx.attempt_id, this.#leaseManager.nextLeaseExpiryIso(this.#now()));
        const handle = this.#leaseManager.register({
          attemptId: ctx.attempt_id,
          stageRunId: ctx.stage_run_id,
          taskId: ctx.task_id,
          executorId: ctx.executor_id,
          localPid: ctx.local_pid,
          sessionRef: ctx.executor_session_ref ?? undefined,
          hasInProcessRunner: false,
        });
        const watchedPid = ctx.local_pid;
        const watcher = setInterval(() => {
          if (
            handle.detached
            || handle.controller.signal.aborted
            || this.#leaseManager.getActiveHandle(ctx.attempt_id) !== handle
          ) {
            clearInterval(watcher);
            return;
          }
          if (isProcessAlive(watchedPid)) {
            return;
          }
          clearInterval(watcher);
          this.#leaseManager.unregister(ctx.attempt_id);
          const settlePromise = (async () => {
            if (handle.detached) return;
            const latestCtx = this.#store
              .listRunningAttemptsWithContext()
              .find((r) => r.attempt_id === ctx.attempt_id);
            if (!latestCtx) return;
            await this.reconcileAttemptContext(latestCtx);
          })();
          this.#reattachPromises.add(settlePromise);
          void settlePromise.finally(() => this.#reattachPromises.delete(settlePromise));
        }, 200);
        watcher.unref?.();
        handle.onDispose = () => {
          clearInterval(watcher);
        };
      } else {
        return this.#commitReconciledOutcome(ctx, 'lost', recOutcome);
      }

      this.#onRunwayChanged?.({
        kind: 'reconciled',
        task_id: ctx.task_id,
        stage_run_id: ctx.stage_run_id,
        attempt_id: ctx.attempt_id,
        state: 'still_running',
      });
      return 'reattached';
    }

    return this.#commitReconciledOutcome(ctx, recState, recOutcome);
  }

  async #settleReattachedAttempt(
    ctx: RunningAttemptContext,
    observedArtifacts: ReadonlyArray<{ readonly path: string; readonly sha256?: string }>,
  ): Promise<'reattached' | 'harvested' | 'interrupted' | 'skipped_paused' | 'skipped_preserved'> {
    if (ctx.task_status === 'paused_by_human' || ctx.stage_status === 'paused_by_human') {
      this.#store.markAttemptInterrupted(ctx.attempt_id, 'paused_by_human_preserved', {
        task_id: ctx.task_id,
        stage_run_id: ctx.stage_run_id,
      });
      return 'skipped_paused';
    }

    if (
      ctx.stage_status === 'human_gate'
      || ctx.stage_status === 'cancelled'
      || ctx.task_status === 'cancelled'
    ) {
      this.#store.markAttemptInterrupted(ctx.attempt_id, 'stage_state_preserved', {
        stage_status: ctx.stage_status,
        task_status: ctx.task_status,
      });
      return 'skipped_preserved';
    }

    const adapter = this.#registry.getOptional(ctx.executor_id);
    let recState: 'still_running' | 'completed' | 'failed' | 'lost' = 'lost';
    let recOutcome: ExecutionOutcome | undefined;

    if (adapter) {
      try {
        const res = await adapter.reconcile({
          attempt_id: ctx.attempt_id,
          session_ref: ctx.executor_session_ref ?? undefined,
          local_pid: ctx.local_pid ?? undefined,
          workspace_root: ctx.workspace_root,
        });
        recState = res.state;
        recOutcome = res.outcome;
      } catch (error) {
        recState = 'failed';
        recOutcome = {
          status: 'failed',
          artifact_refs: [],
          error: {
            code: 'RECONCILE_ERROR',
            message: error instanceof Error ? error.message : String(error),
            retryable: true,
          },
        };
      }
    } else if (ctx.local_pid && isProcessAlive(ctx.local_pid)) {
      recState = 'still_running';
    }

    const preservedAfterReattachReconcile = this.#preserveConcurrentStageSovereignty(ctx);
    if (preservedAfterReattachReconcile) {
      this.#removePreSnapshot(ctx.attempt_id);
      return preservedAfterReattachReconcile;
    }

    if (recState === 'still_running') {
      if (ctx.local_pid && isProcessAlive(ctx.local_pid)) {
        return await this.reconcileAttemptContext(ctx, { skipReattachStream: true });
      }
      recState = 'lost';
    }

    return this.#commitReconciledOutcome(ctx, recState, recOutcome, observedArtifacts);
  }

  #preSnapshotPath(attemptId: string): string {
    const safeId = attemptId.replace(/[^a-zA-Z0-9._-]/g, '_');
    return path.join(this.#preSnapshotDir, `${safeId}.json`);
  }

  #persistPreSnapshot(attemptId: string, snapshot: WorkspaceSnapshot): void {
    try {
      fs.mkdirSync(this.#preSnapshotDir, { recursive: true, mode: 0o700 });
      const filePath = this.#preSnapshotPath(attemptId);
      const tmpPath = `${filePath}.${process.pid}.tmp`;
      const files = Object.fromEntries([...snapshot.files].map(([rel, file]) => [rel, file.sha256]));
      const payload = snapshot.artifactDomain !== undefined && snapshot.artifactDomain !== null
        ? { files, truncated: snapshot.truncated, artifact_domain: snapshot.artifactDomain }
        : { files, truncated: snapshot.truncated };
      fs.writeFileSync(tmpPath, JSON.stringify(payload), { mode: 0o600 });
      fs.renameSync(tmpPath, filePath);
    } catch {
      // Best-effort baseline persistence
    }
  }

  #loadPreSnapshot(attemptId: string): WorkspaceSnapshot | null {
    try {
      const parsed = JSON.parse(fs.readFileSync(this.#preSnapshotPath(attemptId), 'utf8')) as unknown;
      if (!isRecord(parsed)) return null;
      const digests = isRecord(parsed.files) ? parsed.files : parsed;
      const files = new Map<string, WorkspaceFileDigest>();
      for (const [rel, digest] of Object.entries(digests)) {
        if (typeof digest === 'string') files.set(rel, { sha256: digest });
      }
      let artifactDomain: readonly string[] | null = null;
      if (Array.isArray(parsed.artifact_domain)) {
        try {
          artifactDomain = normalizeArtifactDomain(
            parsed.artifact_domain.filter((x): x is string => typeof x === 'string'),
          );
        } catch {
          artifactDomain = null;
        }
      }
      // Legacy snapshots contained a digest map with a fixed 2,000-file budget.
      const truncated = typeof parsed.truncated === 'boolean' ? parsed.truncated : files.size >= 2000;
      return artifactDomain !== null ? { files, truncated, artifactDomain } : { files, truncated };
    } catch {
      return null;
    }
  }

  #removePreSnapshot(attemptId: string): void {
    try {
      fs.rmSync(this.#preSnapshotPath(attemptId), { force: true });
    } catch {
      // ignore
    }
  }

  #harvestWorkspaceDiffForReconcile(
    ctx: RunningAttemptContext,
  ): Array<{ readonly path: string; readonly sha256?: string }> {
    const baseline = this.#loadPreSnapshot(ctx.attempt_id);
    if (!baseline && ctx.role === 'reviewer') return [];
    const effectiveDomain = baseline?.artifactDomain !== undefined
      ? baseline.artifactDomain
      : normalizeArtifactDomain(ctx.artifact_domain);
    return this.#diffWorkspaceFiles(
      ctx.workspace_root,
      ctx.attempt_id,
      Date.parse(ctx.started_at),
      baseline,
      effectiveDomain,
    );
  }

  #preserveConcurrentStageSovereignty(
    ctx: RunningAttemptContext,
  ): 'skipped_paused' | 'skipped_preserved' | null {
    const latestStage = this.#store.getStageRun(ctx.stage_run_id);
    const latestTask = this.#store.getTask(ctx.task_id).task;
    if (latestTask.status === 'paused_by_human' || latestStage.status === 'paused_by_human') {
      this.#store.markAttemptInterrupted(ctx.attempt_id, 'paused_by_human_preserved', {
        task_id: ctx.task_id,
        stage_run_id: ctx.stage_run_id,
      });
      return 'skipped_paused';
    }
    if (
      latestStage.status === 'human_gate'
      || latestStage.status === 'cancelled'
      || latestTask.status === 'cancelled'
    ) {
      this.#store.markAttemptInterrupted(ctx.attempt_id, 'stage_state_preserved', {
        stage_status: latestStage.status,
        task_status: latestTask.status,
      });
      return 'skipped_preserved';
    }
    return null;
  }

  #commitReconciledOutcome(
    ctx: RunningAttemptContext,
    recState: 'completed' | 'failed' | 'lost',
    recOutcome: ExecutionOutcome | undefined,
    extraArtifacts: ReadonlyArray<{ readonly path: string; readonly sha256?: string }> = [],
  ): 'harvested' | 'interrupted' | 'skipped_paused' | 'skipped_preserved' {
    const preservedBefore = this.#preserveConcurrentStageSovereignty(ctx);
    if (preservedBefore) {
      this.#removePreSnapshot(ctx.attempt_id);
      return preservedBefore;
    }

    const latestStage = this.#store.getStageRun(ctx.stage_run_id);
    const ts = nowIso();
    const ownerId = ctx.agent_id ?? 'opl.runway';

    if (this.#store.getAttempt(ctx.attempt_id).status !== 'running') {
      this.#removePreSnapshot(ctx.attempt_id);
      return 'skipped_preserved';
    }
    if (recState === 'completed') {
      const taskBundle = this.#store.getTask(ctx.task_id);
      const query = { task_id: ctx.task_id };
      const explicit = [...(recOutcome?.artifact_refs ?? []), ...extraArtifacts];
      const verifiedArtifacts = this.#normalizeObservedArtifacts(ctx.workspace_root, [
        ...explicit, ...this.#harvestWorkspaceDiffForReconcile(ctx),
      ]);
      try {
        const result = this.#commitAttemptOutcome({
          taskBundle, latestStage, attempt: ctx, role: ctx.role, options: {}, reconciled: true,
          packet: {
            workspace_root: ctx.workspace_root,
            prior_artifacts: queryArtifacts(this.#db, query),
            prior_timeline: queryTimeline(this.#db, query),
          },
          outcome: recOutcome ?? { status: 'succeeded', artifact_refs: [] },
          verifiedArtifacts,
          explicitArtifactPaths: this.#collectConfinedPaths(ctx.workspace_root, explicit),
        });
        this.#onRunwayChanged?.({
          kind: 'reconciled', task_id: ctx.task_id, stage_run_id: ctx.stage_run_id,
          attempt_id: ctx.attempt_id, state: result.outcome.status === 'failed' ? 'failed' : result.stage_run.status,
        });
        return result.stage_run.status === 'human_gate' ? 'interrupted' : 'harvested';
      } catch (error) {
        if (error instanceof RunwayError && error.code === 'REVISION_CONFLICT') {
          const preserved = this.#preserveConcurrentStageSovereignty(ctx);
          if (preserved) return preserved;
        }
        throw error;
      }
    }

    // 'failed' or 'lost' -> NEVER auto-replay; converge to human_gate + typed_blocker
    const blockerCode = sanitizeLedgerCode(
      recState === 'failed' ? recOutcome?.error?.code : 'executor_lost_after_restart',
      recState === 'failed' ? 'executor_failed_after_restart' : 'executor_lost_after_restart',
    );
    const blockerMsg = sanitizeLedgerSummary(
      recOutcome?.error?.message,
      `Attempt '${ctx.attempt_id}' was ${recState} across daemon restart; inspect workspace before retrying.`,
    );
    const humanGateJson = JSON.stringify({
      kind: 'restart_reconcile_blocker',
      attempt_id: ctx.attempt_id,
      question: blockerMsg,
      options: ['retry_stage', 'resume_with_note', 'cancel'],
    });

    try {
      this.#store.commitStageTransitionAtomic({
        stage_run_id: ctx.stage_run_id,
        expected_revision: latestStage.revision,
        next_stage_status: 'human_gate',
        human_gate_json: humanGateJson,
        task_status: 'awaiting_human',
        attempt_update: {
          attempt_id: ctx.attempt_id,
          status: recState === 'failed' ? 'failed' : 'interrupted',
          usage_json: recOutcome?.usage ? JSON.stringify(recOutcome.usage) : undefined,
          error_json: JSON.stringify({ code: blockerCode, message: blockerMsg }),
        },
        ledger_entries: [
          {
            task_id: ctx.task_id,
            stage_run_id: ctx.stage_run_id,
            attempt_id: ctx.attempt_id,
            entry_kind: 'typed_blocker',
            owner_id: 'opl.runway',
            payload: {
              code: blockerCode,
              summary: blockerMsg,
              retryable: true,
              next_safe_action: 'inspect_and_decide',
            },
            created_at: ts,
          },
        ],
      });
    } catch (error) {
      if (error instanceof RunwayError && error.code === 'REVISION_CONFLICT') {
        const preservedAfter = this.#preserveConcurrentStageSovereignty(ctx);
        if (preservedAfter) {
          this.#removePreSnapshot(ctx.attempt_id);
          return preservedAfter;
        }
      }
      throw error;
    }
    this.#removePreSnapshot(ctx.attempt_id);
    this.#onRunwayChanged?.({
      kind: 'reconciled',
      task_id: ctx.task_id,
      stage_run_id: ctx.stage_run_id,
      attempt_id: ctx.attempt_id,
      state: recState,
    });
    return 'interrupted';
  }

  async reconcile(): Promise<ReconcileReport> {
    const runningAttempts = this.#store.listRunningAttemptsWithContext();
    let reattached = 0;
    let harvested = 0;
    let interrupted = 0;
    let skippedPaused = 0;
    let skippedPreserved = 0;

    for (const ctx of runningAttempts) {
      const outcome = await this.reconcileAttemptContext(ctx);
      if (outcome === 'reattached') reattached += 1;
      else if (outcome === 'harvested') harvested += 1;
      else if (outcome === 'interrupted') interrupted += 1;
      else if (outcome === 'skipped_paused') skippedPaused += 1;
      else skippedPreserved += 1;
    }

    const orphanedStages = this.#store.listOrphanedRunningStages();
    const ts = nowIso();
    for (const orphan of orphanedStages) {
      if (orphan.task_status === 'paused_by_human' || orphan.task_status === 'cancelled') {
        skippedPaused += 1;
        continue;
      }
      this.#store.commitStageTransitionAtomic({
        stage_run_id: orphan.stage_run_id,
        expected_revision: orphan.revision,
        next_stage_status: 'human_gate',
        human_gate_json: JSON.stringify({
          kind: 'orphaned_running_stage',
          question: `Stage '${orphan.stage_id}' was left in running state without an active attempt.`,
          options: ['retry_stage', 'cancel'],
        }),
        task_status: 'awaiting_human',
        ledger_entries: [
          {
            task_id: orphan.task_id,
            stage_run_id: orphan.stage_run_id,
            entry_kind: 'typed_blocker',
            owner_id: 'opl.runway',
            payload: {
              code: 'orphaned_running_stage',
              summary: 'Stage had status=running with no live attempt after restart.',
              retryable: true,
            },
            created_at: ts,
          },
        ],
      });
      interrupted += 1;
    }

    return {
      scanned_attempts: runningAttempts.length,
      scanned_orphaned_stages: orphanedStages.length,
      reattached,
      harvested,
      interrupted,
      skipped_paused: skippedPaused,
      skipped_preserved: skippedPreserved,
    };
  }
}
