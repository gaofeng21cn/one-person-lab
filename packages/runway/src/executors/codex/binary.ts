import os from 'node:os';
import path from 'node:path';
import { isExecutableFile, posixGuiFallbackPathDirs } from '@opl/core';
import { RunwayError } from '../../errors.ts';
import { readEnginePreferences, type EngineSourceMode } from '../engine-preferences.ts';

export type CodexBinarySource = 'explicit' | 'env' | 'path' | 'runtime';

export interface CodexBinaryInfo {
  readonly path: string;
  readonly source: CodexBinarySource;
}

export interface ResolveCodexBinaryOptions {
  readonly sourceMode?: EngineSourceMode;
  readonly stateDir?: string;
}

function resolveHomeDir(env: NodeJS.ProcessEnv = process.env): string {
  return env.HOME?.trim() || env.USERPROFILE?.trim() || os.homedir();
}

export function codexRuntimeRoot(env: NodeJS.ProcessEnv): string {
  const override = env.OPL_RUNTIME_ROOT?.trim();
  if (override) return path.resolve(override);
  const home = resolveHomeDir(env);
  if (process.platform === 'darwin') return path.resolve(home, 'Library', 'Application Support', 'OPL', 'runtime');
  if (process.platform === 'win32') {
    return path.resolve(env.LOCALAPPDATA?.trim() || path.join(home, 'AppData', 'Local'), 'OPL', 'runtime');
  }
  return path.resolve(env.XDG_STATE_HOME?.trim() || path.join(home, '.local', 'state'), 'opl', 'runtime');
}

export function managedCodexBinary(env: NodeJS.ProcessEnv): string {
  return path.join(codexRuntimeRoot(env), 'current', 'bin', process.platform === 'win32' ? 'codex.exe' : 'codex');
}

export function resolveCodexFromRuntime(env: NodeJS.ProcessEnv = process.env): CodexBinaryInfo | null {
  const candidate = managedCodexBinary(env);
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

function resolveCodexFromPath(env: NodeJS.ProcessEnv = process.env): CodexBinaryInfo | null {
  const managedBinDir = path.dirname(managedCodexBinary(env));
  const pathEntries = (env.PATH ?? '')
    .split(path.delimiter)
    .map((entry) => entry.trim())
    .filter((entry) => Boolean(entry) && !isSameDir(entry, managedBinDir));

  for (const entry of pathEntries) {
    const candidate = path.join(entry, process.platform === 'win32' ? 'codex.exe' : 'codex');
    if (isExecutableFile(candidate)) {
      return { path: candidate, source: 'path' };
    }
    if (process.platform === 'win32') {
      const cmdCandidate = path.join(entry, 'codex.cmd');
      if (isExecutableFile(cmdCandidate)) {
        return { path: cmdCandidate, source: 'path' };
      }
    }
  }
  return null;
}

function resolveCodexFromGuiFallbackDirs(env: NodeJS.ProcessEnv): CodexBinaryInfo | null {
  const managedBinDir = path.dirname(managedCodexBinary(env));
  const fallbackDirs = posixGuiFallbackPathDirs(env, {
    requireOptInForCustomEnv: true,
    extraDirs: ['/Applications/Codex.app/Contents/Resources'],
  });
  for (const dir of fallbackDirs) {
    if (isSameDir(dir, managedBinDir)) continue;
    const candidate = path.join(dir, 'codex');
    if (isExecutableFile(candidate)) {
      return { path: candidate, source: 'path' };
    }
  }
  return null;
}

export function resolveExternalCodexBinary(env: NodeJS.ProcessEnv = process.env): CodexBinaryInfo | null {
  return resolveCodexFromPath(env) ?? resolveCodexFromGuiFallbackDirs(env);
}

export function resolveCodexBinary(
  explicitBinaryPath?: string,
  env: NodeJS.ProcessEnv = process.env,
  options: ResolveCodexBinaryOptions = {},
): CodexBinaryInfo | null {
  const explicit = explicitBinaryPath?.trim();
  if (explicit) {
    if (!isExecutableFile(explicit)) {
      throw new RunwayError(
        'EXECUTOR_UNAVAILABLE',
        `Configured Codex binary '${explicit}' does not exist or is not executable.`,
        { codex_binary: explicit, source: 'explicit' },
      );
    }
    return { path: explicit, source: 'explicit' };
  }

  const envCandidate = env.OPL_CODEX_BIN?.trim();
  const autoPinnedByDesktop =
    env.OPL_CODEX_RUNTIME_SOURCE === 'opl_managed_current'
    || env.OPL_CODEX_RUNTIME_SOURCE === 'opl_desktop_discovered';
  if (envCandidate && !autoPinnedByDesktop) {
    if (!isExecutableFile(envCandidate)) {
      throw new RunwayError(
        'EXECUTOR_UNAVAILABLE',
        'OPL_CODEX_BIN is set but does not point to an executable Codex binary.',
        { codex_binary: envCandidate, env_var: 'OPL_CODEX_BIN' },
      );
    }
    return { path: envCandidate, source: 'env' };
  }

  const mode = options.sourceMode ?? readEnginePreferences(env, options.stateDir).engine_source;
  if (mode === 'external') {
    return resolveExternalCodexBinary(env) ?? resolveCodexFromRuntime(env);
  }
  return resolveCodexFromRuntime(env) ?? resolveExternalCodexBinary(env);
}
