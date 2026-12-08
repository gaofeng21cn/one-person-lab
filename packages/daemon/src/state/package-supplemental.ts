import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { isRecord } from '@opl/core';
import type { InstalledPackageRecord } from '@opl/pack';
import { fileStatFingerprint } from './file-stat-cache.ts';

export const SUPPLEMENTAL_HANDLER_TIMEOUT_MS = 15 * 60_000;

export interface SupplementalReceiptReadback {
  readonly installed: boolean;
  readonly installed_bytes?: number;
  readonly file_count?: number;
  readonly location?: string;
  readonly updated_at?: string;
}

export function defaultSupplementalCacheDir(packageId: string): string {
  const overrideRoot = process.env.OPL_SUPPLEMENTAL_CACHE_ROOT?.trim();
  if (overrideRoot) return path.resolve(overrideRoot, packageId);
  const xdgCache = process.env.XDG_CACHE_HOME?.trim();
  if (xdgCache) return path.resolve(xdgCache, packageId);
  return path.join(os.homedir(), '.cache', packageId);
}

export function daemonSupplementalReceiptPath(
  stateDir: string,
  packageId: string,
  profileId: string,
): string {
  return path.join(stateDir, 'supplemental', packageId, `${profileId}.json`);
}

export function supplementalReceiptCandidatePaths(
  packageId: string,
  profileId: string,
  stateDir?: string,
): string[] {
  const markerName = `opl-supplemental-${profileId}.json`;
  const candidates: string[] = [];
  const overrideRoot = process.env.OPL_SUPPLEMENTAL_CACHE_ROOT?.trim();
  if (overrideRoot) {
    candidates.push(path.resolve(overrideRoot, packageId, markerName));
  } else {
    const xdgCache = process.env.XDG_CACHE_HOME?.trim();
    if (xdgCache) {
      candidates.push(path.resolve(xdgCache, packageId, markerName));
    }
    candidates.push(path.join(os.homedir(), '.cache', packageId, markerName));
  }
  if (stateDir) {
    candidates.push(daemonSupplementalReceiptPath(stateDir, packageId, profileId));
  }
  return [...new Set(candidates)];
}

function positiveInt(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value > 0
    ? Math.trunc(value)
    : undefined;
}

export function readSupplementalProfileReceipt(
  pkg: InstalledPackageRecord,
  profileId: string,
  stateDir?: string,
): SupplementalReceiptReadback {
  for (const candidate of supplementalReceiptCandidatePaths(pkg.package_id, profileId, stateDir)) {
    let raw: string;
    try {
      if (!fs.lstatSync(candidate, { throwIfNoEntry: false })?.isFile()) continue;
      raw = fs.readFileSync(candidate, 'utf8');
    } catch {
      continue;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      continue;
    }
    if (!isRecord(parsed) || parsed.installed !== true) continue;
    if (typeof parsed.package_id === 'string' && parsed.package_id !== pkg.package_id) continue;
    if (typeof parsed.profile_id === 'string' && parsed.profile_id !== profileId) continue;
    if (typeof parsed.version !== 'string' || parsed.version !== pkg.version) continue;
    const location = typeof parsed.location === 'string' && parsed.location.trim()
      ? parsed.location.trim()
      : undefined;
    if (location && !fs.existsSync(location)) continue;
    const markerPath = typeof parsed.marker_path === 'string' && parsed.marker_path.trim()
      ? parsed.marker_path.trim()
      : undefined;
    if (markerPath && !fs.existsSync(markerPath)) continue;
    const installedBytes = positiveInt(parsed.installed_bytes) ?? positiveInt(parsed.size_bytes);
    const fileCount = positiveInt(parsed.file_count);
    const updatedAt = typeof parsed.updated_at === 'string' && parsed.updated_at.trim()
      ? parsed.updated_at.trim()
      : undefined;
    return {
      installed: true,
      ...(installedBytes ? { installed_bytes: installedBytes } : {}),
      ...(fileCount ? { file_count: fileCount } : {}),
      ...(location ? { location } : {}),
      ...(updatedAt ? { updated_at: updatedAt } : {}),
    };
  }
  return { installed: false };
}

export function supplementalReceiptsFingerprint(
  installed: readonly InstalledPackageRecord[],
  stateDir?: string,
): string {
  const parts: string[] = [];
  for (const pkg of installed) {
    const profiles = pkg.manifest.distribution?.supplemental_profiles;
    if (!profiles?.length) continue;
    for (const profile of profiles) {
      for (const candidate of supplementalReceiptCandidatePaths(pkg.package_id, profile.id, stateDir)) {
        const statFp = fileStatFingerprint(candidate, false);
        parts.push(`${pkg.package_id}:${profile.id}:${candidate}:${statFp}`);
        if (statFp !== 'missing') {
          try {
            const parsed = JSON.parse(fs.readFileSync(candidate, 'utf8')) as unknown;
            if (isRecord(parsed) && typeof parsed.location === 'string' && parsed.location.trim()) {
              parts.push(`loc:${parsed.location}:${fileStatFingerprint(parsed.location, false)}`);
            }
          } catch {
            // Best-effort fingerprint tracking.
          }
        }
      }
    }
  }
  return parts.join('\0');
}

export function writeDaemonSupplementalReceipt(
  stateDir: string,
  record: {
    readonly package_id: string;
    readonly profile_id: string;
    readonly version: string;
    readonly location?: string;
    readonly installed_bytes?: number;
    readonly file_count?: number;
    readonly marker_path?: string;
  },
): string {
  const target = daemonSupplementalReceiptPath(stateDir, record.package_id, record.profile_id);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  const payload = {
    schema_version: 'opl.supplemental_receipt.v1',
    package_id: record.package_id,
    profile_id: record.profile_id,
    version: record.version,
    installed: true,
    ...(record.location ? { location: record.location } : {}),
    ...(record.installed_bytes ? { installed_bytes: record.installed_bytes } : {}),
    ...(record.file_count ? { file_count: record.file_count } : {}),
    ...(record.marker_path ? { marker_path: record.marker_path } : {}),
    updated_at: new Date().toISOString(),
  };
  const tmp = `${target}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, `${JSON.stringify(payload, null, 2)}\n`, 'utf8');
  fs.renameSync(tmp, target);
  return target;
}

export function removeDaemonSupplementalReceipt(
  stateDir: string,
  packageId: string,
  profileId: string,
): void {
  const target = daemonSupplementalReceiptPath(stateDir, packageId, profileId);
  try {
    fs.rmSync(target, { force: true });
  } catch {
    // Ignore absent receipt.
  }
}

export function removeAllDaemonSupplementalReceipts(
  stateDir: string,
  packageId: string,
): void {
  const dir = path.join(stateDir, 'supplemental', packageId);
  try {
    fs.rmSync(dir, { recursive: true, force: true });
  } catch {
    // Ignore absent directory.
  }
}
