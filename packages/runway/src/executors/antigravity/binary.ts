import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { isExecutableFile, posixGuiFallbackPathDirs } from '@opl/core';
import { RunwayError } from '../../errors.ts';
import { codexRuntimeRoot } from '../codex/binary.ts';

export type AgyBinarySource = 'explicit' | 'env' | 'path' | 'runtime';

export interface AgyBinaryInfo {
  readonly path: string;
  readonly source: AgyBinarySource;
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

function resolveAgyFromPath(env: NodeJS.ProcessEnv): AgyBinaryInfo | null {
  const pathEntries = (env.PATH ?? '')
    .split(path.delimiter)
    .map((entry) => entry.trim())
    .filter(Boolean);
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
  const fallbackDirs = posixGuiFallbackPathDirs(env, {
    requireOptInForCustomEnv: true,
    extraDirs: ['/Applications/Antigravity.app/Contents/Resources/app/bin'],
  });
  for (const dir of fallbackDirs) {
    const candidate = path.join(dir, 'agy');
    if (isExecutableFile(candidate)) {
      return { path: candidate, source: 'path' };
    }
  }
  return null;
}

export function resolveAgyBinary(
  explicitBinaryPath?: string,
  env: NodeJS.ProcessEnv = process.env,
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
  if (envCandidate) {
    if (!isExecutableFile(envCandidate)) {
      throw new RunwayError(
        'EXECUTOR_UNAVAILABLE',
        'OPL_AGY_BIN is set but does not point to an executable Antigravity binary.',
        { agy_binary: envCandidate, env_var: 'OPL_AGY_BIN' },
      );
    }
    return { path: envCandidate, source: 'env' };
  }

  return resolveAgyFromPath(env) ?? resolveAgyFromRuntime(env) ?? resolveAgyFromGuiFallbackDirs(env);
}

export function observedAgyVersion(binaryPath: string | null | undefined): string | null {
  if (!binaryPath || !isExecutableFile(binaryPath)) return null;
  try {
    const out = spawnSync(binaryPath, ['--version'], {
      encoding: 'utf8',
      timeout: 2500,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const combined = `${out.stdout ?? ''}\n${out.stderr ?? ''}`.trim();
    const match = /(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)/.exec(combined);
    return match ? match[1] : null;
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
