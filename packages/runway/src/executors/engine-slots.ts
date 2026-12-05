import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import { existsSync, lstatSync, readdirSync, readFileSync, readlinkSync } from 'node:fs';
import path from 'node:path';
import { isExecutableFile, isProcessAlive } from '@opl/core';

export type ManagedEngineId = 'codex' | 'agy';

export interface EngineSlotReceipt {
  readonly schema: 'opl_engine_slot_receipt.v1';
  readonly engine_id: ManagedEngineId;
  readonly version: string;
  readonly source: string;
  readonly binary_rel_path: string;
  readonly sha256?: string;
  readonly installed_at: string;
}

export interface EngineLeaseHandle {
  readonly engineId: ManagedEngineId;
  readonly version: string;
  readonly pid: number;
  readonly leasePath: string;
  release(): Promise<void>;
}

interface EngineHealthState {
  readonly schema: 'opl_engine_slot_health.v1';
  readonly failures: Record<string, { consecutive: number; last_failed_at: string; quarantined?: boolean }>;
}

export interface EngineSlotInspection {
  readonly engine_id: ManagedEngineId;
  readonly current_version: string | null;
  readonly previous_version: string | null;
  readonly installed_versions: readonly string[];
  readonly active_leases: readonly { version: string; pid: number }[];
  readonly quarantined_versions: readonly string[];
}

const HEALTH_FAILURE_WINDOW_MS = 10_000;
const QUARANTINE_FAILURE_THRESHOLD = 2;

function sanitizeVersionSegment(raw: string): string {
  const trimmed = raw.trim();
  const safe = trimmed.replace(/[^0-9A-Za-z._-]/g, '_');
  return safe && safe !== '.' && safe !== '..' ? safe : `rev-${Date.now()}`;
}

function engineBinaryName(engineId: ManagedEngineId): string {
  return process.platform === 'win32' ? `${engineId}.exe` : engineId;
}

export function engineRootDir(runtimeRoot: string, engineId: ManagedEngineId): string {
  return path.join(runtimeRoot, 'engines', engineId);
}

export function engineVersionsDir(runtimeRoot: string, engineId: ManagedEngineId): string {
  return path.join(engineRootDir(runtimeRoot, engineId), 'versions');
}

export function engineActiveLeasesDir(runtimeRoot: string): string {
  return path.join(runtimeRoot, 'active-leases');
}

function readPointerVersion(pointerPath: string): string | null {
  try {
    const st = lstatSync(pointerPath);
    if (!st.isSymbolicLink()) return null;
    const target = readlinkSync(pointerPath);
    const normalized = target.replace(/\\/g, '/').replace(/\/+$/, '');
    const parts = normalized.split('/');
    const idx = parts.lastIndexOf('versions');
    if (idx >= 0 && parts[idx + 1]) return parts[idx + 1]!;
    return path.basename(normalized) || null;
  } catch {
    return null;
  }
}

async function atomicReplaceSymlink(linkPath: string, targetRelative: string, type: 'dir' | 'file'): Promise<void> {
  const dir = path.dirname(linkPath);
  await fs.mkdir(dir, { recursive: true });
  const tmpLink = path.join(dir, `.${path.basename(linkPath)}.${process.pid}.${crypto.randomUUID().slice(0, 8)}.tmp`);
  try {
    await fs.symlink(targetRelative, tmpLink, type);
    await fs.rename(tmpLink, linkPath);
  } catch (error) {
    await fs.rm(tmpLink, { force: true });
    throw error;
  }
}

function readHealthState(runtimeRoot: string, engineId: ManagedEngineId): EngineHealthState {
  const filePath = path.join(engineRootDir(runtimeRoot, engineId), 'health.json');
  try {
    const parsed = JSON.parse(readFileSync(filePath, 'utf8')) as EngineHealthState;
    if (parsed?.schema === 'opl_engine_slot_health.v1' && parsed.failures && typeof parsed.failures === 'object') {
      return parsed;
    }
  } catch {
    // Missing health state defaults to clean.
  }
  return { schema: 'opl_engine_slot_health.v1', failures: {} };
}

async function writeHealthState(runtimeRoot: string, engineId: ManagedEngineId, state: EngineHealthState): Promise<void> {
  const filePath = path.join(engineRootDir(runtimeRoot, engineId), 'health.json');
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${process.pid}.${crypto.randomUUID().slice(0, 6)}.tmp`;
  await fs.writeFile(tmp, `${JSON.stringify(state, null, 2)}\n`, { mode: 0o600 });
  await fs.rename(tmp, filePath);
}

export async function listActiveEngineLeases(
  runtimeRoot: string,
  engineId?: ManagedEngineId,
): Promise<Array<{ engineId: ManagedEngineId; version: string; pid: number; leasePath: string }>> {
  const leaseDir = engineActiveLeasesDir(runtimeRoot);
  if (!existsSync(leaseDir)) return [];
  const entries = readdirSync(leaseDir, { withFileTypes: true });
  const active: Array<{ engineId: ManagedEngineId; version: string; pid: number; leasePath: string }> = [];
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.endsWith('.lease')) continue;
    const full = path.join(leaseDir, entry.name);
    try {
      const parsed = JSON.parse(readFileSync(full, 'utf8')) as {
        engine_id?: ManagedEngineId;
        version?: string;
        pid?: number;
      };
      const pid = Number(parsed.pid);
      if (!parsed.engine_id || !parsed.version || !Number.isSafeInteger(pid) || pid <= 0) {
        await fs.rm(full, { force: true });
        continue;
      }
      if (!isProcessAlive(pid)) {
        await fs.rm(full, { force: true });
        continue;
      }
      if (!engineId || parsed.engine_id === engineId) {
        active.push({ engineId: parsed.engine_id, version: parsed.version, pid, leasePath: full });
      }
    } catch {
      await fs.rm(full, { force: true });
    }
  }
  return active;
}

export async function acquireEngineLease(input: {
  readonly runtimeRoot: string;
  readonly engineId: ManagedEngineId;
  readonly version?: string;
  readonly pid?: number;
}): Promise<EngineLeaseHandle> {
  const version = input.version
    ? sanitizeVersionSegment(input.version)
    : (readPointerVersion(path.join(engineRootDir(input.runtimeRoot, input.engineId), 'current')) ?? 'unmanaged');
  const pid = input.pid ?? process.pid;
  const leaseDir = engineActiveLeasesDir(input.runtimeRoot);
  await fs.mkdir(leaseDir, { recursive: true });
  const leasePath = path.join(
    leaseDir,
    `${input.engineId}-${version}-${pid}-${crypto.randomUUID().slice(0, 8)}.lease`,
  );
  await fs.writeFile(
    leasePath,
    JSON.stringify({
      engine_id: input.engineId,
      version,
      pid,
      acquired_at: new Date().toISOString(),
    }),
    { mode: 0o600 },
  );
  return {
    engineId: input.engineId,
    version,
    pid,
    leasePath,
    async release() {
      await fs.rm(leasePath, { force: true });
    },
  };
}

async function linkCompatibilityShim(
  runtimeRoot: string,
  engineId: ManagedEngineId,
  versionDir: string,
  binaryRelPath: string,
): Promise<string> {
  const binName = engineBinaryName(engineId);
  const compatBinDir = path.join(runtimeRoot, 'current', 'bin');
  const compatBin = path.join(compatBinDir, binName);
  const targetBin = path.join(versionDir, binaryRelPath);
  await fs.mkdir(compatBinDir, { recursive: true });
  if (process.platform === 'win32') {
    const tmp = `${compatBin}.${crypto.randomUUID().slice(0, 8)}.tmp`;
    await fs.copyFile(targetBin, tmp);
    await fs.rename(tmp, compatBin);
  } else {
    const relTarget = path.relative(compatBinDir, targetBin);
    await atomicReplaceSymlink(compatBin, relTarget, 'file');
  }
  return compatBin;
}

export async function gcEngineSlots(
  runtimeRoot: string,
  engineId: ManagedEngineId,
): Promise<{ removed: string[]; retained: string[] }> {
  const versionsDir = engineVersionsDir(runtimeRoot, engineId);
  if (!existsSync(versionsDir)) return { removed: [], retained: [] };
  const root = engineRootDir(runtimeRoot, engineId);
  const currentVer = readPointerVersion(path.join(root, 'current'));
  const previousVer = readPointerVersion(path.join(root, 'previous'));
  const leases = await listActiveEngineLeases(runtimeRoot, engineId);
  const leasedVersions = new Set(leases.map((item) => item.version));

  const protectedSet = new Set<string>();
  if (currentVer) protectedSet.add(currentVer);
  if (previousVer) protectedSet.add(previousVer);
  for (const v of leasedVersions) protectedSet.add(v);

  const removed: string[] = [];
  const retained: string[] = [];
  for (const entry of readdirSync(versionsDir, { withFileTypes: true })) {
    if (!entry.isDirectory() || entry.name.startsWith('.')) continue;
    if (protectedSet.has(entry.name)) {
      retained.push(entry.name);
      continue;
    }
    await fs.rm(path.join(versionsDir, entry.name), { recursive: true, force: true });
    removed.push(entry.name);
  }
  return { removed, retained };
}

export async function stageAndActivateEngineSlot(input: {
  readonly runtimeRoot: string;
  readonly engineId: ManagedEngineId;
  readonly version: string;
  readonly sourceDir: string;
  readonly binaryRelPath: string;
  readonly source: string;
  readonly sha256?: string;
}): Promise<{
  readonly version: string;
  readonly previousVersion: string | null;
  readonly slotDir: string;
  readonly compatBinaryPath: string;
  readonly gc: { removed: string[]; retained: string[] };
}> {
  const safeVersion = sanitizeVersionSegment(input.version);
  const root = engineRootDir(input.runtimeRoot, input.engineId);
  const versionsDir = engineVersionsDir(input.runtimeRoot, input.engineId);
  await fs.mkdir(versionsDir, { recursive: true });

  const candidateBin = path.join(input.sourceDir, input.binaryRelPath);
  if (!isExecutableFile(candidateBin)) {
    throw new Error(`Staged ${input.engineId} binary is not executable: ${candidateBin}`);
  }

  let slotVersion = safeVersion;
  let slotDir = path.join(versionsDir, slotVersion);
  if (existsSync(slotDir)) {
    // Preserve any existing directory (especially if leased by a running session) under a unique revision suffix.
    slotVersion = `${safeVersion}-${crypto.randomUUID().slice(0, 6)}`;
    slotDir = path.join(versionsDir, slotVersion);
  }

  const receipt: EngineSlotReceipt = {
    schema: 'opl_engine_slot_receipt.v1',
    engine_id: input.engineId,
    version: slotVersion,
    source: input.source,
    binary_rel_path: input.binaryRelPath,
    ...(input.sha256 ? { sha256: input.sha256 } : {}),
    installed_at: new Date().toISOString(),
  };

  await fs.rename(input.sourceDir, slotDir);
  await fs.writeFile(
    path.join(slotDir, 'engine-receipt.json'),
    `${JSON.stringify(receipt, null, 2)}\n`,
    { mode: 0o600 },
  );

  const currentLink = path.join(root, 'current');
  const previousLink = path.join(root, 'previous');
  const oldCurrent = readPointerVersion(currentLink);

  if (oldCurrent && oldCurrent !== slotVersion && existsSync(path.join(versionsDir, oldCurrent))) {
    await atomicReplaceSymlink(previousLink, path.join('versions', oldCurrent), 'dir');
  }
  await atomicReplaceSymlink(currentLink, path.join('versions', slotVersion), 'dir');
  const compatBinaryPath = await linkCompatibilityShim(
    input.runtimeRoot,
    input.engineId,
    slotDir,
    input.binaryRelPath,
  );

  // Clear stale failure count when a fresh version is activated.
  const health = readHealthState(input.runtimeRoot, input.engineId);
  if (health.failures[slotVersion]) {
    const nextFailures = { ...health.failures };
    delete nextFailures[slotVersion];
    await writeHealthState(input.runtimeRoot, input.engineId, { ...health, failures: nextFailures });
  }

  const gc = await gcEngineSlots(input.runtimeRoot, input.engineId);
  return {
    version: slotVersion,
    previousVersion: oldCurrent,
    slotDir,
    compatBinaryPath,
    gc,
  };
}

export async function rollbackEngineSlot(input: {
  readonly runtimeRoot: string;
  readonly engineId: ManagedEngineId;
}): Promise<{ rolledBack: boolean; activeVersion: string | null; failedVersion: string | null }> {
  const root = engineRootDir(input.runtimeRoot, input.engineId);
  const versionsDir = engineVersionsDir(input.runtimeRoot, input.engineId);
  const currentLink = path.join(root, 'current');
  const previousLink = path.join(root, 'previous');
  const currentVer = readPointerVersion(currentLink);
  const previousVer = readPointerVersion(previousLink);
  if (!previousVer || previousVer === currentVer) {
    return { rolledBack: false, activeVersion: currentVer, failedVersion: currentVer };
  }
  const prevDir = path.join(versionsDir, previousVer);
  if (!existsSync(prevDir)) {
    return { rolledBack: false, activeVersion: currentVer, failedVersion: currentVer };
  }
  let binaryRelPath = path.join('bin', engineBinaryName(input.engineId));
  try {
    const receipt = JSON.parse(readFileSync(path.join(prevDir, 'engine-receipt.json'), 'utf8')) as EngineSlotReceipt;
    if (receipt?.binary_rel_path) binaryRelPath = receipt.binary_rel_path;
  } catch {
    // Fall back to canonical bin/<engine>.
  }
  await atomicReplaceSymlink(currentLink, path.join('versions', previousVer), 'dir');
  await linkCompatibilityShim(input.runtimeRoot, input.engineId, prevDir, binaryRelPath);
  return { rolledBack: true, activeVersion: previousVer, failedVersion: currentVer };
}

export async function recordEngineLaunchFailure(input: {
  readonly runtimeRoot: string;
  readonly engineId: ManagedEngineId;
  readonly version: string;
  readonly elapsedMs: number;
}): Promise<{ quarantined: boolean; rolledBack: boolean; activeVersion: string | null }> {
  if (input.elapsedMs > HEALTH_FAILURE_WINDOW_MS) {
    return {
      quarantined: false,
      rolledBack: false,
      activeVersion: readPointerVersion(path.join(engineRootDir(input.runtimeRoot, input.engineId), 'current')),
    };
  }
  const ver = sanitizeVersionSegment(input.version);
  const health = readHealthState(input.runtimeRoot, input.engineId);
  const prev = health.failures[ver]?.consecutive ?? 0;
  const consecutive = prev + 1;
  const quarantined = consecutive >= QUARANTINE_FAILURE_THRESHOLD;
  await writeHealthState(input.runtimeRoot, input.engineId, {
    schema: 'opl_engine_slot_health.v1',
    failures: {
      ...health.failures,
      [ver]: {
        consecutive,
        last_failed_at: new Date().toISOString(),
        quarantined,
      },
    },
  });
  if (quarantined) {
    const rb = await rollbackEngineSlot({ runtimeRoot: input.runtimeRoot, engineId: input.engineId });
    return { quarantined: true, rolledBack: rb.rolledBack, activeVersion: rb.activeVersion };
  }
  return {
    quarantined: false,
    rolledBack: false,
    activeVersion: readPointerVersion(path.join(engineRootDir(input.runtimeRoot, input.engineId), 'current')),
  };
}

export async function inspectEngineSlots(input: {
  readonly runtimeRoot: string;
  readonly engineId: ManagedEngineId;
}): Promise<EngineSlotInspection> {
  const root = engineRootDir(input.runtimeRoot, input.engineId);
  const versionsDir = engineVersionsDir(input.runtimeRoot, input.engineId);
  const installedVersions = existsSync(versionsDir)
    ? readdirSync(versionsDir, { withFileTypes: true })
        .filter((e) => e.isDirectory() && !e.name.startsWith('.'))
        .map((e) => e.name)
        .sort()
    : [];
  const leases = await listActiveEngineLeases(input.runtimeRoot, input.engineId);
  const health = readHealthState(input.runtimeRoot, input.engineId);
  const quarantined = Object.entries(health.failures)
    .filter(([, rec]) => rec.quarantined === true)
    .map(([ver]) => ver)
    .sort();
  return {
    engine_id: input.engineId,
    current_version: readPointerVersion(path.join(root, 'current')),
    previous_version: readPointerVersion(path.join(root, 'previous')),
    installed_versions: installedVersions,
    active_leases: leases.map((l) => ({ version: l.version, pid: l.pid })),
    quarantined_versions: quarantined,
  };
}
