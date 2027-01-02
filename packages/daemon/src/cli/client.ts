import { spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { acquireAdvisoryLock, isProcessAlive, isRecord, KernelError, mergePosixGuiFallbackPath, reclaimLockFileAtomically, resolveStatePaths, type AdvisoryLockHandle, type StatePaths } from '@opl/core';
import { DaemonRpcError } from '../errors.ts';
import type { DaemonSessionFilePayload } from '../server/socket-server.ts';

function resolveClientCodexHome(): string {
  return path.resolve(
    process.env.CODEX_HOME?.trim()
    || path.join(process.env.HOME?.trim() || os.homedir(), '.codex'),
  );
}

const IN_FLIGHT_BOOTS = new Map<string, Promise<DaemonSessionFilePayload>>();

export interface RpcCallOptions {
  readonly stateDir?: string;
  readonly autoStart?: boolean;
  readonly timeoutMs?: number;
}

function readSessionFile(sessionPath: string): DaemonSessionFilePayload | null {
  if (!fs.existsSync(sessionPath)) return null;
  try {
    const raw = JSON.parse(fs.readFileSync(sessionPath, 'utf8')) as unknown;
    if (!isRecord(raw)) return null;
    if (
      typeof raw.pid !== 'number'
      || typeof raw.socket_path !== 'string'
      || typeof raw.token !== 'string'
      || typeof raw.version !== 'string'
    ) {
      return null;
    }
    return raw as unknown as DaemonSessionFilePayload;
  } catch {
    return null;
  }
}

export function probeSocket(socketPath: string, timeoutMs = 300): Promise<boolean> {
  return new Promise((resolve) => {
    if (process.platform !== 'win32' && !fs.existsSync(socketPath)) {
      resolve(false);
      return;
    }
    const sock = net.createConnection(socketPath);
    let done = false;
    const finish = (ok: boolean) => {
      if (done) return;
      done = true;
      sock.destroy();
      resolve(ok);
    };
    sock.setTimeout(timeoutMs, () => finish(false));
    sock.once('connect', () => finish(true));
    sock.once('error', () => finish(false));
  });
}

function sleepMs(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function resolveDaemonEntrypointPath(): {
  readonly command: string;
  readonly args: string[];
} {
  const daemonTs = path.resolve(import.meta.dirname, '../../bin/opld');
  if (fs.existsSync(daemonTs)) {
    return { command: daemonTs, args: [] };
  }
  const srcDaemon = path.resolve(import.meta.dirname, '../daemon.ts');
  return {
    command: process.execPath,
    args: ['--conditions=opl-source', '--experimental-strip-types', srcDaemon],
  };
}

async function acquireBootLockAsync(lockPath: string, timeoutMs = 5_000): Promise<AdvisoryLockHandle> {
  const deadline = Date.now() + timeoutMs;
  while (true) {
    try {
      return acquireAdvisoryLock(lockPath, {
        ownerId: `boot_${process.pid}`,
        staleAfterMs: 15_000,
        timeoutMs: 0,
      });
    } catch (error) {
      if (Date.now() >= deadline) {
        throw error;
      }
      await sleepMs(20);
    }
  }
}

async function spawnDetachedDaemonSerialized(paths: StatePaths): Promise<DaemonSessionFilePayload> {
  fs.mkdirSync(paths.run_dir, { recursive: true, mode: 0o700 });
  const bootLockPath = path.join(paths.run_dir, 'opld.boot.lock');
  const bootLock = await acquireBootLockAsync(bootLockPath, 5_000);
  try {
    const existingSession = readSessionFile(paths.session_file);
    if (existingSession && existingSession.pid > 0 && /^[0-9a-f]{64}$/i.test(existingSession.token)) {
      const reachable = await probeSocket(existingSession.socket_path, 300);
      if (reachable) return existingSession;
    }

    const logsDir = path.join(paths.state_dir, 'logs');
    fs.mkdirSync(logsDir, { recursive: true });
    const logFile = path.join(logsDir, 'opld.log');
    const logFd = fs.openSync(logFile, 'a', 0o600);

    const daemonBin = resolveDaemonEntrypointPath();
    const mergedPath = mergePosixGuiFallbackPath(process.env, [
      '/Applications/Codex.app/Contents/Resources',
      '/Applications/Antigravity.app/Contents/Resources/app/bin',
    ]);
    const child = spawn(daemonBin.command, daemonBin.args, {
      cwd: paths.state_dir,
      env: { ...process.env, PATH: mergedPath, OPL_STATE_DIR: paths.state_dir },
      detached: true,
      stdio: ['ignore', logFd, logFd],
    });
    child.unref();
    fs.closeSync(logFd);

    const deadline = Date.now() + 5_000;
    let exitedGraceWindowUntil = 0;
    while (Date.now() < deadline) {
      const sess = readSessionFile(paths.session_file);
      if (sess && sess.pid > 0 && /^[0-9a-f]{64}$/i.test(sess.token)) {
        if (await probeSocket(sess.socket_path, 250)) {
          return sess;
        }
      }
      if (child.exitCode !== null && child.exitCode !== 0) {
        if (exitedGraceWindowUntil === 0) {
          exitedGraceWindowUntil = Math.min(deadline, Date.now() + 600);
        }
        if (Date.now() >= exitedGraceWindowUntil) {
          const racedSess = readSessionFile(paths.session_file);
          if (racedSess && racedSess.pid > 0 && /^[0-9a-f]{64}$/i.test(racedSess.token)) {
            if (await probeSocket(racedSess.socket_path, 250)) {
              return racedSess;
            }
          }
          throw new DaemonRpcError(
            -32000,
            'DAEMON_START_FAILED',
            `Detached opld exited early with code ${child.exitCode}.`,
          );
        }
      }
      await sleepMs(25);
    }

    throw new DaemonRpcError(
      -32000,
      'DAEMON_START_TIMEOUT',
      `Timed out waiting 5s for opld readiness at ${paths.session_file}.`,
    );
  } finally {
    bootLock.release();
  }
}

export async function spawnDetachedDaemon(paths: StatePaths): Promise<DaemonSessionFilePayload> {
  const existingSession = readSessionFile(paths.session_file);
  if (existingSession && existingSession.pid > 0 && /^[0-9a-f]{64}$/i.test(existingSession.token)) {
    const reachable = await probeSocket(existingSession.socket_path, 300);
    if (reachable) return existingSession;
  }

  const key = path.resolve(paths.run_dir);
  const inFlight = IN_FLIGHT_BOOTS.get(key);
  if (inFlight) {
    return await inFlight;
  }

  const bootPromise = spawnDetachedDaemonSerialized(paths).finally(() => {
    IN_FLIGHT_BOOTS.delete(key);
  });
  IN_FLIGHT_BOOTS.set(key, bootPromise);
  return await bootPromise;
}

export async function getDaemonStatus(stateDir?: string): Promise<{
  readonly running: boolean;
  readonly status: 'running' | 'stopped';
  readonly pid: number | null;
  readonly version: string | null;
  readonly socket_path: string;
  readonly session_file: string;
}> {
  const paths = resolveStatePaths({ stateDir });
  const sess = readSessionFile(paths.session_file);
  if (!sess) {
    return {
      running: false,
      status: 'stopped',
      pid: null,
      version: null,
      socket_path: paths.socket_path,
      session_file: paths.session_file,
    };
  }
  const alive = isProcessAlive(sess.pid) && (await probeSocket(sess.socket_path, 300));
  if (!alive) {
    return {
      running: false,
      status: 'stopped',
      pid: null,
      version: null,
      socket_path: paths.socket_path,
      session_file: paths.session_file,
    };
  }

  try {
    const health = (await callDaemonRpc('daemon.health', {}, { stateDir, autoStart: false })) as Record<
      string,
      unknown
    >;
    return {
      running: true,
      status: 'running',
      pid: typeof health.pid === 'number' ? health.pid : sess.pid,
      version: typeof health.version === 'string' ? health.version : sess.version,
      socket_path: sess.socket_path,
      session_file: paths.session_file,
    };
  } catch {
    return {
      running: true,
      status: 'running',
      pid: sess.pid,
      version: sess.version,
      socket_path: sess.socket_path,
      session_file: paths.session_file,
    };
  }
}

function readDaemonLock(lockPath: string): { pid: number; acquired_at: string } | null {
  try {
    const raw: unknown = JSON.parse(fs.readFileSync(lockPath, 'utf8'));
    if (!isRecord(raw) || raw.owner_id !== 'opld' || typeof raw.pid !== 'number'
      || !Number.isSafeInteger(raw.pid) || raw.pid <= 0 || typeof raw.acquired_at !== 'string') return null;
    return { pid: raw.pid, acquired_at: raw.acquired_at };
  } catch {
    return null;
  }
}

function requestSignal(pid: number, signal: NodeJS.Signals): void {
  try {
    process.kill(pid, signal);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error;
  }
}

function runtimeFilesGone(paths: StatePaths): boolean {
  return !fs.existsSync(paths.session_file) && !fs.existsSync(paths.lock_file)
    && (process.platform === 'win32' || !fs.existsSync(paths.socket_path));
}

export async function stopDaemonGracefully(stateDir?: string): Promise<{
  readonly ok: true;
  readonly stopped: boolean;
}> {
  const paths = resolveStatePaths({ stateDir });
  if (!fs.existsSync(paths.run_dir)) return { ok: true, stopped: true };
  const bootLock = await acquireBootLockAsync(path.join(paths.run_dir, 'opld.boot.lock'));
  try {
    const session = readSessionFile(paths.session_file);
    const lock = readDaemonLock(paths.lock_file);
    const pid = lock?.pid ?? session?.pid;
    if (!pid) return { ok: true, stopped: runtimeFilesGone(paths) };
    const sameSession = (current: DaemonSessionFilePayload) => current.pid === pid
      && (!session || current.token === session.token) && current.socket_path === paths.socket_path;
    const sameLock = () => {
      const current = readDaemonLock(paths.lock_file);
      return lock !== null && current?.pid === pid && current.acquired_at === lock.acquired_at;
    };
    if (session && !sameSession(session)) return { ok: true, stopped: false };

    if (isProcessAlive(pid)) {
      if (session) {
        try {
          await sendSingleRpcOverSocket(session, 'daemon.shutdown', {}, 3000);
        } catch (error) {
          if (error instanceof DaemonRpcError && error.rpcCode === -32001) throw error;
          if (sameLock()) requestSignal(pid, 'SIGTERM');
        }
      } else if (sameLock()) requestSignal(pid, 'SIGTERM');

      const deadline = Date.now() + 3000;
      let signaled = false;
      while (isProcessAlive(pid) && Date.now() < deadline) {
        if (!signaled && Date.now() >= deadline - 600 && sameLock()) {
          signaled = true;
          requestSignal(pid, 'SIGTERM');
        }
        await sleepMs(25);
      }
      if (isProcessAlive(pid) && sameLock()) {
        requestSignal(pid, 'SIGKILL');
        await sleepMs(50);
      }
    }

    if (isProcessAlive(pid)) return { ok: true, stopped: false };
    if (runtimeFilesGone(paths)) return { ok: true, stopped: true };
    // A foreground daemon can start independently of the CLI boot lock. Take
    // the runtime lock before unlinking anything it could already have replaced.
    if (fs.existsSync(paths.lock_file) && !reclaimLockFileAtomically(paths.lock_file, sameLock)) {
      return { ok: true, stopped: false };
    }
    let cleanup: AdvisoryLockHandle;
    try {
      cleanup = acquireAdvisoryLock(paths.lock_file, { ownerId: 'opld_stop_cleanup', staleAfterMs: 0, preserveLiveHolder: true });
    } catch (error) {
      if (error instanceof KernelError && error.code === 'LOCK_CONTENTION') return { ok: true, stopped: false };
      throw error;
    }
    try {
      const current = readSessionFile(paths.session_file);
      if ((current && !sameSession(current)) || (!current && fs.existsSync(paths.session_file))) {
        return { ok: true, stopped: false };
      }
      if (process.platform !== 'win32' && fs.lstatSync(paths.socket_path, { throwIfNoEntry: false })?.isSocket()) {
        fs.unlinkSync(paths.socket_path);
      }
      if (current) fs.unlinkSync(paths.session_file);
    } finally {
      cleanup.release();
    }
    return { ok: true, stopped: runtimeFilesGone(paths) };
  } finally {
    bootLock.release();
  }
}

export async function callDaemonRpc(
  method: string,
  params: Record<string, unknown> = {},
  options: RpcCallOptions = {},
): Promise<unknown> {
  const paths = resolveStatePaths({ stateDir: options.stateDir });
  let session = readSessionFile(paths.session_file);
  const autoStart = options.autoStart !== false;

  if (!session || !(await probeSocket(session.socket_path, 250))) {
    if (!autoStart) {
      throw new DaemonRpcError(-32000, 'DAEMON_NOT_RUNNING', 'opld daemon is not running.');
    }
    session = await spawnDetachedDaemon(paths);
  }

  return sendSingleRpcOverSocket(session, method, params, options.timeoutMs ?? 15_000);
}

export class PersistentDaemonRpcClient {
  readonly #stateDir?: string;
  readonly #autoStart: boolean;
  readonly #defaultTimeoutMs: number;
  #sock: net.Socket | null = null;
  #connectPromise: Promise<net.Socket> | null = null;
  #buffer = '';
  #nextId = 1;
  #closed = false;
  readonly #pending = new Map<number, {
    resolve: (value: unknown) => void;
    reject: (err: Error) => void;
    timer: ReturnType<typeof setTimeout>;
  }>();

  constructor(options: RpcCallOptions = {}) {
    this.#stateDir = options.stateDir;
    this.#autoStart = options.autoStart !== false;
    this.#defaultTimeoutMs = options.timeoutMs ?? 15_000;
  }

  #rejectAll(err: Error): void {
    for (const [id, entry] of this.#pending) {
      clearTimeout(entry.timer);
      entry.reject(err);
      this.#pending.delete(id);
    }
  }

  async #ensureConnected(): Promise<net.Socket> {
    if (this.#closed) {
      throw new DaemonRpcError(-32000, 'CLIENT_CLOSED', 'Persistent RPC client is closed.');
    }
    if (this.#sock && !this.#sock.destroyed) return this.#sock;
    if (this.#connectPromise) return this.#connectPromise;

    const promise = (async () => {
      const paths = resolveStatePaths({ stateDir: this.#stateDir });
      let session = readSessionFile(paths.session_file);
      if (!session || !(await probeSocket(session.socket_path, 250))) {
        if (!this.#autoStart) {
          throw new DaemonRpcError(-32000, 'DAEMON_NOT_RUNNING', 'opld daemon is not running.');
        }
        session = await spawnDetachedDaemon(paths);
      }

      const sock = net.createConnection(session.socket_path);
      sock.setEncoding('utf8');
      this.#buffer = '';

      await new Promise<void>((resolve, reject) => {
        const onErr = (err: Error) => {
          sock.destroy();
          reject(new DaemonRpcError(-32000, 'SOCKET_ERROR', err.message));
        };
        sock.once('error', onErr);
        sock.once('connect', () => {
          sock.off('error', onErr);
          resolve();
        });
      });

      this.#sock = sock;
      sock.on('data', (chunk: string) => {
        this.#buffer += chunk;
        let nl: number;
        while ((nl = this.#buffer.indexOf('\n')) >= 0) {
          const line = this.#buffer.slice(0, nl).trim();
          this.#buffer = this.#buffer.slice(nl + 1);
          if (!line) continue;
          let frame: unknown;
          try { frame = JSON.parse(line); } catch { continue; }
          if (!isRecord(frame) || typeof frame.id !== 'number') continue;
          const entry = this.#pending.get(frame.id);
          if (!entry) continue;
          this.#pending.delete(frame.id);
          clearTimeout(entry.timer);
          if (isRecord(frame.error)) {
            const errObj = frame.error;
            const errData = isRecord(errObj.data) ? errObj.data : {};
            const errCode = typeof errData.code === 'string' ? errData.code : 'RPC_ERROR';
            entry.reject(
              new DaemonRpcError(
                typeof errObj.code === 'number' ? errObj.code : -32000,
                errCode,
                typeof errObj.message === 'string' ? errObj.message : 'RPC error',
                errData,
              ),
            );
          } else {
            entry.resolve(frame.result);
          }
        }
      });
      const cleanup = () => {
        if (this.#sock === sock) this.#sock = null;
        this.#rejectAll(new DaemonRpcError(-32000, 'SOCKET_CLOSED', 'Daemon socket closed before completing RPC.'));
      };
      sock.on('error', cleanup);
      sock.on('close', cleanup);

      await this.#sendRaw(sock, 'daemon.handshake', {
        token: session.token,
        client_kind: 'opl_cli',
        codex_home: resolveClientCodexHome(),
        api_version: '2.0',
      }, this.#defaultTimeoutMs);
      return sock;
    })();

    this.#connectPromise = promise;
    try {
      return await promise;
    } finally {
      this.#connectPromise = null;
    }
  }

  #sendRaw(sock: net.Socket, method: string, params: Record<string, unknown>, timeoutMs: number): Promise<unknown> {
    const id = this.#nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.#pending.delete(id);
        reject(new DaemonRpcError(-32000, 'RPC_TIMEOUT', `RPC '${method}' timed out after ${timeoutMs}ms.`));
      }, timeoutMs);
      this.#pending.set(id, { resolve, reject, timer });
      sock.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
    });
  }

  async call(method: string, params: Record<string, unknown> = {}, timeoutMs = this.#defaultTimeoutMs): Promise<unknown> {
    const sock = await this.#ensureConnected();
    return this.#sendRaw(sock, method, params, timeoutMs);
  }

  close(): void {
    this.#closed = true;
    if (this.#sock) {
      this.#sock.end();
      this.#sock.destroy();
      this.#sock = null;
    }
    this.#rejectAll(new DaemonRpcError(-32000, 'CLIENT_CLOSED', 'Persistent RPC client closed.'));
  }
}

function sendSingleRpcOverSocket(
  session: DaemonSessionFilePayload,
  method: string,
  params: Record<string, unknown>,
  timeoutMs: number,
): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const sock = net.createConnection(session.socket_path);
    let buffer = '';
    let settled = false;
    let handshakeSent = false;
    let callSent = false;

    const finishError = (err: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      sock.destroy();
      reject(err);
    };

    const finishSuccess = (result: unknown) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      sock.end();
      sock.destroy();
      resolve(result);
    };

    const timer = setTimeout(() => {
      finishError(new DaemonRpcError(-32000, 'RPC_TIMEOUT', `RPC '${method}' timed out after ${timeoutMs}ms.`));
    }, timeoutMs);

    sock.setEncoding('utf8');
    sock.on('error', (err) => {
      finishError(new DaemonRpcError(-32000, 'SOCKET_ERROR', err.message));
    });

    sock.on('connect', () => {
      handshakeSent = true;
      sock.write(
        `${JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'daemon.handshake',
          params: {
            token: session.token,
            client_kind: 'opl_cli',
            codex_home: resolveClientCodexHome(),
            api_version: '2.0',
          },
        })}\n`,
      );
    });

    sock.on('data', (chunk: string) => {
      buffer += chunk;
      let nl: number;
      while (!settled && (nl = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, nl).trim();
        buffer = buffer.slice(nl + 1);
        if (!line) continue;

        let frame: unknown;
        try {
          frame = JSON.parse(line);
        } catch {
          continue;
        }
        if (!isRecord(frame)) continue;
        if (!('id' in frame)) continue;

        if (frame.id === 1 && handshakeSent && !callSent) {
          if (isRecord(frame.error)) {
            const errObj = frame.error;
            const errData = isRecord(errObj.data) ? errObj.data : {};
            const errCode = typeof errData.code === 'string' ? errData.code : 'UNAUTHORIZED';
            finishError(
              new DaemonRpcError(
                typeof errObj.code === 'number' ? errObj.code : -32001,
                errCode,
                typeof errObj.message === 'string' ? errObj.message : 'Handshake failed',
                errData,
              ),
            );
            return;
          }
          callSent = true;
          sock.write(
            `${JSON.stringify({
              jsonrpc: '2.0',
              id: 2,
              method,
              params,
            })}\n`,
          );
        } else if (frame.id === 2) {
          if (isRecord(frame.error)) {
            const errObj = frame.error;
            const errData = isRecord(errObj.data) ? errObj.data : {};
            const errCode = typeof errData.code === 'string' ? errData.code : 'RPC_ERROR';
            finishError(
              new DaemonRpcError(
                typeof errObj.code === 'number' ? errObj.code : -32000,
                errCode,
                typeof errObj.message === 'string' ? errObj.message : 'RPC error',
                errData,
              ),
            );
            return;
          }
          finishSuccess(frame.result);
        }
      }
    });

    sock.once('close', () => {
      if (!settled) {
        finishError(new DaemonRpcError(-32000, 'SOCKET_CLOSED', 'Daemon socket closed before completing RPC.'));
      }
    });
  });
}
