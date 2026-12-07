import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { isExecutableFile, posixGuiFallbackPathDirs } from '@opl/core';
import { RunwayError } from '../../errors.ts';
import { codexRuntimeRoot } from '../codex/binary.ts';
import { readEnginePreferences, type EngineSourceMode } from '../engine-preferences.ts';

export type AgyBinarySource = 'explicit' | 'env' | 'path' | 'runtime';

export interface AgyBinaryInfo {
  readonly path: string;
  readonly source: AgyBinarySource;
}

export interface ResolveAgyBinaryOptions {
  readonly sourceMode?: EngineSourceMode;
  readonly stateDir?: string;
}

export function agyRuntimeRoot(env: NodeJS.ProcessEnv = process.env): string {
  return codexRuntimeRoot(env);
}

export function managedAgyBinary(env: NodeJS.ProcessEnv = process.env): string {
  return path.join(agyRuntimeRoot(env), 'current', 'bin', process.platform === 'win32' ? 'agy.exe' : 'agy');
}

export function resolveAgyFromRuntime(env: NodeJS.ProcessEnv = process.env): AgyBinaryInfo | null {
  const candidate = managedAgyBinary(env);
  if (!isExecutableFile(candidate)) return null;
  return { path: candidate, source: 'runtime' };
}

function isSameDir(dirA: string, dirB: string): boolean {
  const normA = path.resolve(dirA);
  const normB = path.resolve(dirB);
  return process.platform === 'win32'
    ? normA.toLowerCase() === normB.toLowerCase()
    : normA === normB;
}

function resolveAgyFromPath(env: NodeJS.ProcessEnv): AgyBinaryInfo | null {
  const managedBinDir = path.dirname(managedAgyBinary(env));
  const pathEntries = (env.PATH ?? '')
    .split(path.delimiter)
    .map((entry) => entry.trim())
    .filter((entry) => Boolean(entry) && !isSameDir(entry, managedBinDir));
  for (const entry of pathEntries) {
    const candidate = path.join(entry, process.platform === 'win32' ? 'agy.exe' : 'agy');
    if (isExecutableFile(candidate)) {
      return { path: candidate, source: 'path' };
    }
    if (process.platform === 'win32') {
      const cmdCandidate = path.join(entry, 'agy.cmd');
      if (isExecutableFile(cmdCandidate)) {
        return { path: cmdCandidate, source: 'path' };
      }
    }
  }
  return null;
}

function resolveAgyFromGuiFallbackDirs(env: NodeJS.ProcessEnv): AgyBinaryInfo | null {
  const managedBinDir = path.dirname(managedAgyBinary(env));
  const fallbackDirs = posixGuiFallbackPathDirs(env, {
    requireOptInForCustomEnv: true,
    extraDirs: ['/Applications/Antigravity.app/Contents/Resources/app/bin'],
  });
  for (const dir of fallbackDirs) {
    if (isSameDir(dir, managedBinDir)) continue;
    const candidate = path.join(dir, 'agy');
    if (isExecutableFile(candidate)) {
      return { path: candidate, source: 'path' };
    }
  }
  return null;
}

export function resolveExternalAgyBinary(env: NodeJS.ProcessEnv = process.env): AgyBinaryInfo | null {
  return resolveAgyFromPath(env) ?? resolveAgyFromGuiFallbackDirs(env);
}

export function resolveAgyBinary(
  explicitBinaryPath?: string,
  env: NodeJS.ProcessEnv = process.env,
  options: ResolveAgyBinaryOptions = {},
): AgyBinaryInfo | null {
  const explicit = explicitBinaryPath?.trim();
  if (explicit) {
    if (!isExecutableFile(explicit)) {
      throw new RunwayError(
        'EXECUTOR_UNAVAILABLE',
        `Configured Antigravity binary '${explicit}' does not exist or is not executable.`,
        { agy_binary: explicit, source: 'explicit' },
      );
    }
    return { path: explicit, source: 'explicit' };
  }

  const envCandidate = env.OPL_AGY_BIN?.trim();
  const autoPinnedByDesktop =
    env.OPL_AGY_RUNTIME_SOURCE === 'opl_managed_current'
    || env.OPL_AGY_RUNTIME_SOURCE === 'opl_desktop_discovered';
  if (envCandidate && !autoPinnedByDesktop) {
    if (!isExecutableFile(envCandidate)) {
      throw new RunwayError(
        'EXECUTOR_UNAVAILABLE',
        'OPL_AGY_BIN is set but does not point to an executable Antigravity binary.',
        { agy_binary: envCandidate, env_var: 'OPL_AGY_BIN' },
      );
    }
    return { path: envCandidate, source: 'env' };
  }

  const mode = options.sourceMode ?? readEnginePreferences(env, options.stateDir).engine_source;
  if (mode === 'external') {
    return resolveExternalAgyBinary(env) ?? resolveAgyFromRuntime(env);
  }
  return resolveAgyFromRuntime(env) ?? resolveExternalAgyBinary(env);
}

export function observedAgyVersion(binaryPath: string | null | undefined): string | null {
  if (!binaryPath || !isExecutableFile(binaryPath)) return null;
  try {
    const out = spawnSync(binaryPath, ['--version'], {
      encoding: 'utf8',
      timeout: 2500,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    if (out.status !== 0 || out.error) return null;
    const combined = `${out.stdout ?? ''}\n${out.stderr ?? ''}`.trim();
    const match = /(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)/.exec(combined);
    return match ? match[1]! : null;
  } catch {
    return null;
  }
}

export function parseAgyModelsOutput(stdout: string): Array<{ readonly id: string; readonly label: string }> {
  const models: Array<{ readonly id: string; readonly label: string }> = [];
  for (const rawLine of stdout.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('Fetching')) continue;
    const parts = line.split(/\t+/);
    const id = (parts[0] ?? '').trim();
    if (!id || !/^[a-z0-9][a-z0-9._-]+$/i.test(id)) continue;
    const label = (parts[1] ?? id).trim();
    models.push({ id, label });
  }
  return models;
}
