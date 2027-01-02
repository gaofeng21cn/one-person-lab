import { spawn, type ChildProcess } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { Readable } from 'node:stream';
import { DaemonRpcError } from '../errors.ts';

const IDLE_TTL_MS = 60_000;
const MAX_PYTHON_WORKERS = 4;
const MAX_ESM_WORKERS = 2;
const MAX_STDOUT_BYTES = 2 * 1024 * 1024;
const MAX_STDERR_BYTES = 512 * 1024;
const PYTHON_COMMAND_RE = /^python(?:3(?:\.\d+)?)?(?:\.exe)?$/i;
const ESM_WATCHED_EXTENSIONS = new Set(['.mjs', '.js', '.ts', '.cjs', '.json']);
const ESM_IGNORED_DIRS = new Set(['node_modules', '.git', '.venv', '__pycache__', 'tmp', 'coverage']);

export interface WarmCliResult {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
}

const PYTHON_BOOTSTRAP = [
  'import importlib, io, json, linecache, logging, os, runpy, sys, traceback',
  'MAX_OUT, MAX_ERR = 2097152, 524288',
  'ctrl = os.fdopen(3, "w", encoding="utf-8", buffering=1)',
  'class _StreamProxy:',
  '    def __init__(self, target):',
  '        self._target = target',
  '    def _set_target(self, target):',
  '        self._target = target',
  '    def write(self, data):',
  '        return self._target.write(data)',
  '    def writelines(self, lines):',
  '        return self._target.writelines(lines)',
  '    def flush(self):',
  '        return self._target.flush()',
  '    def isatty(self):',
  '        return False',
  '    def fileno(self):',
  '        raise io.UnsupportedOperation("fileno")',
  '    def __getattr__(self, name):',
  '        return getattr(self._target, name)',
  '_orig_in, _orig_out, _orig_err = sys.stdin, sys.stdout, sys.stderr',
  '_out_proxy = _StreamProxy(_orig_out)',
  '_err_proxy = _StreamProxy(_orig_err)',
  'sys.stdout = _out_proxy',
  'sys.stderr = _err_proxy',
  '_BASELINE_MODULES = set(sys.modules.keys())',
  'def _norm_roots(roots):',
  '    out = []',
  '    for r in roots:',
  '        if not r:',
  '            continue',
  '        try:',
  '            out.append(os.path.realpath(r))',
  '        except OSError:',
  '            pass',
  '    return out',
  'def _is_under_local_root(path_str, local_roots):',
  '    if not path_str:',
  '        return False',
  '    lower = path_str.lower()',
  '    if lower.endswith((".so", ".pyd", ".dylib")):',
  '        return False',
  '    try:',
  '        real_p = os.path.realpath(path_str)',
  '    except OSError:',
  '        return False',
  '    parts = set(real_p.split(os.sep))',
  '    if "site-packages" in parts or "dist-packages" in parts:',
  '        return False',
  '    for root in local_roots:',
  '        try:',
  '            if os.path.commonpath([root, real_p]) == root:',
  '                return True',
  '        except ValueError:',
  '            pass',
  '    return False',
  'def _is_local_pure_python(mod, local_roots):',
  '    if mod is None:',
  '        return False',
  '    mod_file = getattr(mod, "__file__", None)',
  '    if isinstance(mod_file, str):',
  '        return _is_under_local_root(mod_file, local_roots)',
  '    mod_path = getattr(mod, "__path__", None)',
  '    if mod_path is not None:',
  '        try:',
  '            entries = list(mod_path)',
  '        except Exception:',
  '            entries = []',
  '        return any(_is_under_local_root(p, local_roots) for p in entries if isinstance(p, str))',
  '    return False',
  'while True:',
  '    line = _orig_in.readline()',
  '    if not line:',
  '        break',
  '    req = json.loads(line)',
  '    old_env = os.environ.copy()',
  '    old_cwd = os.getcwd()',
  '    old_argv = sys.argv[:]',
  '    old_path = sys.path[:]',
  '    out_buf, err_buf = io.StringIO(), io.StringIO()',
  '    code = 0',
  '    script = req["script"]',
  '    script_dir = os.path.dirname(script)',
  '    pp = [p for p in req["env"].get("PYTHONPATH", "").split(os.pathsep) if p]',
  '    local_roots = _norm_roots([script_dir, req["cwd"], *pp])',
  '    try:',
  '        os.environ.clear()',
  '        os.environ.update(req["env"])',
  '        os.chdir(req["cwd"])',
  '        sys.argv = [script, *req["args"]]',
  '        sys.path[:] = ([script_dir] if script_dir else []) + pp + [p for p in old_path if p not in pp and p != script_dir]',
  '        _out_proxy._set_target(out_buf)',
  '        _err_proxy._set_target(err_buf)',
  '        sys.stdin = io.StringIO(req.get("stdin_text") or "")',
  '        sys.stdout = _out_proxy',
  '        sys.stderr = _err_proxy',
  '        try:',
  '            runpy.run_path(script, run_name="__main__")',
  '        except SystemExit as exc:',
  '            if exc.code is None:',
  '                code = 0',
  '            elif isinstance(exc.code, int):',
  '                code = exc.code',
  '            else:',
  '                err_buf.write(str(exc.code) + "\\n")',
  '                code = 1',
  '        except BaseException:',
  '            traceback.print_exc(file=err_buf)',
  '            code = 1',
  '    finally:',
  '        _out_proxy._set_target(_orig_out)',
  '        _err_proxy._set_target(_orig_err)',
  '        sys.stdin, sys.stdout, sys.stderr = _orig_in, _out_proxy, _err_proxy',
  '        os.environ.clear()',
  '        os.environ.update(old_env)',
  '        try:',
  '            os.chdir(old_cwd)',
  '        except OSError:',
  '            pass',
  '        sys.argv[:] = old_argv',
  '        sys.path[:] = old_path',
  '        logging.root.handlers.clear()',
  '        logging.root.setLevel(logging.WARNING)',
  '        for _logger in list(logging.Logger.manager.loggerDict.values()):',
  '            if isinstance(_logger, logging.Logger):',
  '                _logger.handlers.clear()',
  '                _logger.setLevel(logging.NOTSET)',
  '                _logger.propagate = True',
  '        for _mname in list(sys.modules.keys()):',
  '            if _mname in _BASELINE_MODULES:',
  '                continue',
  '            if _is_local_pure_python(sys.modules.get(_mname), local_roots):',
  '                sys.modules.pop(_mname, None)',
  '        importlib.invalidate_caches()',
  '        linecache.clearcache()',
  '    ctrl.write(json.dumps({"exit_code": code, "stdout": out_buf.getvalue()[:MAX_OUT], "stderr": err_buf.getvalue()[:MAX_ERR]}) + "\\n")',
  '    ctrl.flush()',
].join('\n');

const NODE_ESM_BOOTSTRAP = [
  "import fs from 'node:fs';",
  "import readline from 'node:readline';",
  "import { pathToFileURL } from 'node:url';",
  'const ctrl = fs.createWriteStream(null, { fd: 3 });',
  'const send = (obj) => new Promise((resolve, reject) => {',
  '  ctrl.write(JSON.stringify(obj) + "\\n", (err) => (err ? reject(err) : resolve()));',
  '});',
  'const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });',
  'for await (const line of rl) {',
  '  if (!line.trim()) continue;',
  '  const req = JSON.parse(line);',
  '  const oldEnv = { ...process.env };',
  '  const oldCwd = process.cwd();',
  '  try {',
  '    for (const k of Object.keys(process.env)) {',
  '      if (!(k in req.env)) delete process.env[k];',
  '    }',
  '    Object.assign(process.env, req.env);',
  '    process.chdir(req.cwd);',
  '    const url = pathToFileURL(req.modPath).href;',
  '    const mod = await import(url);',
  '    const fn = req.exportName === "default" ? mod.default : mod[req.exportName];',
  '    if (typeof fn !== "function") {',
  '      throw new Error(`Export "${req.exportName}" is not a function in ${req.modPath}`);',
  '    }',
  '    const out = await fn(req.payload);',
  '    const serialized = JSON.stringify(out === undefined ? { ok: true } : out);',
  '    if (serialized === undefined) throw new Error("Handler returned non-JSON value.");',
  '    await send({ ok: true, json: serialized });',
  '  } catch (err) {',
  '    const message = err instanceof Error ? err.message : String(err);',
  '    await send({ ok: false, error: message });',
  '  } finally {',
  '    for (const k of Object.keys(process.env)) {',
  '      if (!(k in oldEnv)) delete process.env[k];',
  '    }',
  '    Object.assign(process.env, oldEnv);',
  '    try { process.chdir(oldCwd); } catch {}',
  '  }',
  '}',
].join('\n');

function envToStrings(env: NodeJS.ProcessEnv): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(env)) {
    if (typeof value === 'string') out[key] = value;
  }
  return out;
}

function isWarmPoolEnabled(): boolean {
  return process.platform !== 'win32' && process.env.OPL_CONTRIBUTION_WARM_POOL !== '0';
}

function resolveEnvMap(env?: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return env ?? process.env;
}

class WarmWorker {
  readonly key: string;
  readonly loadedTreeStamp: string | undefined;
  readonly child: ChildProcess;
  readonly exitPromise: Promise<void>;
  readonly #ctrl: Readable;
  #ctrlBuf = '';
  #closed = false;
  #idleTimer: ReturnType<typeof setTimeout> | null = null;
  #tail: Promise<void> = Promise.resolve();
  #pending: { resolve: (line: string) => void; reject: (err: Error) => void } | null = null;
  #lastUsedAt = Date.now();
  readonly #onClose: (worker: WarmWorker) => void;

  constructor(
    key: string,
    command: string,
    args: readonly string[],
    env: NodeJS.ProcessEnv,
    onClose: (worker: WarmWorker) => void,
    loadedTreeStamp?: string,
  ) {
    this.key = key;
    this.loadedTreeStamp = loadedTreeStamp;
    this.#onClose = onClose;
    this.child = spawn(command, [...args], {
      env,
      stdio: ['pipe', 'ignore', 'ignore', 'pipe'],
    });
    this.child.unref();
    const ctrl = this.child.stdio[3] as Readable | null;
    if (!ctrl) {
      this.#closed = true;
      throw new Error('Control pipe fd 3 unavailable.');
    }
    this.#ctrl = ctrl;
    ctrl.setEncoding('utf8');
    ctrl.on('data', (chunk: string) => {
      this.#ctrlBuf += chunk;
      const nl = this.#ctrlBuf.indexOf('\n');
      if (nl !== -1) {
        const line = this.#ctrlBuf.slice(0, nl);
        this.#ctrlBuf = this.#ctrlBuf.slice(nl + 1);
        const pending = this.#pending;
        this.#pending = null;
        pending?.resolve(line);
      }
    });
    this.child.stdin?.on('error', () => {
      // Handled by exit/close listener.
    });
    ctrl.on('error', () => {
      // Handled by exit/close listener.
    });
    this.exitPromise = new Promise<void>((resolve) => {
      const fail = (err: Error) => {
        if (this.#closed) return;
        this.#closed = true;
        this.#clearIdle();
        const pending = this.#pending;
        this.#pending = null;
        pending?.reject(err);
        this.#onClose(this);
        resolve();
      };
      this.child.once('error', (err) => fail(err));
      this.child.once('close', (code, signal) => {
        fail(new Error(`Warm worker exited (code=${code ?? 'null'}, signal=${signal ?? 'null'}).`));
      });
    });
  }

  get closed(): boolean {
    return this.#closed;
  }

  get lastUsedAt(): number {
    return this.#lastUsedAt;
  }

  #clearIdle(): void {
    if (this.#idleTimer) {
      clearTimeout(this.#idleTimer);
      this.#idleTimer = null;
    }
  }

  #scheduleIdle(): void {
    this.#clearIdle();
    this.#idleTimer = setTimeout(() => {
      void this.dispose();
    }, IDLE_TTL_MS);
    this.#idleTimer.unref?.();
  }

  async send(payload: Record<string, unknown>, timeoutMs: number): Promise<string> {
    const run = async (): Promise<string> => {
      if (this.#closed || !this.child.stdin || this.child.stdin.destroyed) {
        throw new Error('Warm worker closed.');
      }
      this.#clearIdle();
      this.#lastUsedAt = Date.now();
      return await new Promise<string>((resolve, reject) => {
        const timer = setTimeout(() => {
          const pending = this.#pending;
          this.#pending = null;
          void this.dispose('SIGKILL');
          pending?.reject(new DaemonRpcError(-32000, 'ENTRYPOINT_TIMEOUT', `Entrypoint timed out after ${timeoutMs}ms.`));
        }, timeoutMs);
        timer.unref?.();
        this.#pending = {
          resolve: (line) => {
            clearTimeout(timer);
            this.#lastUsedAt = Date.now();
            this.#scheduleIdle();
            resolve(line);
          },
          reject: (err) => {
            clearTimeout(timer);
            reject(err);
          },
        };
        try {
          this.child.stdin!.write(`${JSON.stringify(payload)}\n`);
        } catch (err) {
          clearTimeout(timer);
          this.#pending = null;
          void this.dispose('SIGKILL');
          reject(err instanceof Error ? err : new Error(String(err)));
        }
      });
    };
    const next = this.#tail.then(run, run);
    this.#tail = next.then(() => undefined, () => undefined);
    return next;
  }

  async dispose(signal: NodeJS.Signals = 'SIGTERM'): Promise<void> {
    this.#clearIdle();
    if (!this.#closed && this.child.pid) {
      this.child.ref?.();
      this.child.stdin?.destroy();
      this.#ctrl.destroy();
      try {
        this.child.kill(signal);
      } catch {
        // Already exited.
      }
      const killTimer = signal === 'SIGKILL'
        ? null
        : setTimeout(() => {
            if (!this.#closed && this.child.pid) {
              try {
                this.child.kill('SIGKILL');
              } catch {
                // Already exited.
              }
            }
          }, 150);
      killTimer?.unref?.();
      await Promise.race([
        this.exitPromise,
        new Promise<void>((resolve) => {
          const t = setTimeout(resolve, 400);
          t.unref?.();
        }),
      ]);
      if (killTimer) clearTimeout(killTimer);
    } else {
      await this.exitPromise;
    }
  }
}

class WarmWorkerPool {
  readonly #workers = new Map<string, WarmWorker>();
  readonly #maxSize: number;

  constructor(maxSize: number) {
    this.#maxSize = maxSize;
  }

  getOrCreate(
    key: string,
    command: string,
    args: readonly string[],
    env: NodeJS.ProcessEnv,
    expectedTreeStamp?: string,
  ): WarmWorker | null {
    const existing = this.#workers.get(key);
    if (existing && !existing.closed) {
      if (expectedTreeStamp === undefined || existing.loadedTreeStamp === expectedTreeStamp) {
        return existing;
      }
      this.#workers.delete(key);
      void existing.dispose();
    }
    if (this.#workers.size >= this.#maxSize) {
      let oldest: WarmWorker | null = null;
      for (const worker of this.#workers.values()) {
        if (!oldest || worker.lastUsedAt < oldest.lastUsedAt) oldest = worker;
      }
      if (oldest) {
        this.#workers.delete(oldest.key);
        void oldest.dispose();
      }
    }
    try {
      const worker = new WarmWorker(key, command, args, env, (closed) => {
        if (this.#workers.get(closed.key) === closed) {
          this.#workers.delete(closed.key);
        }
      }, expectedTreeStamp);
      this.#workers.set(key, worker);
      return worker;
    } catch {
      return null;
    }
  }

  killAllSync(): void {
    for (const worker of this.#workers.values()) {
      if (!worker.closed && worker.child.pid) {
        try {
          worker.child.kill('SIGKILL');
        } catch {
          // Already exited.
        }
      }
    }
    this.#workers.clear();
  }

  async dispose(): Promise<void> {
    const active = [...this.#workers.values()];
    this.#workers.clear();
    await Promise.allSettled(active.map((w) => w.dispose()));
  }
}

const pythonPool = new WarmWorkerPool(MAX_PYTHON_WORKERS);
const esmPool = new WarmWorkerPool(MAX_ESM_WORKERS);

let exitHookRegistered = false;
function ensureExitHook(): void {
  if (exitHookRegistered) return;
  exitHookRegistered = true;
  process.once('exit', () => {
    pythonPool.killAllSync();
    esmPool.killAllSync();
  });
}

function computeEsmTreeStamp(modPath: string, cwd: string): string | null {
  const modStat = fs.statSync(modPath, { bigint: true, throwIfNoEntry: false });
  if (!modStat) return null;

  const hash = crypto.createHash('sha256');
  hash.update(`mod:${modStat.dev}:${modStat.ino}:${modStat.size}:${modStat.mtimeNs}\n`);

  const visitedDirs = new Set<string>();
  const walkDir = (dirPath: string): void => {
    const dirStat = fs.statSync(dirPath, { bigint: true, throwIfNoEntry: false });
    if (!dirStat || !dirStat.isDirectory()) return;
    const dirId = `${dirStat.dev}:${dirStat.ino}`;
    if (visitedDirs.has(dirId)) return;
    visitedDirs.add(dirId);

    let entries: string[];
    try {
      entries = fs.readdirSync(dirPath).sort();
    } catch {
      return;
    }

    for (const name of entries) {
      if (ESM_IGNORED_DIRS.has(name)) continue;
      const entryPath = path.join(dirPath, name);
      const lstat = fs.lstatSync(entryPath, { bigint: true, throwIfNoEntry: false });
      if (!lstat) continue;

      if (lstat.isSymbolicLink()) {
        const targetStat = fs.statSync(entryPath, { bigint: true, throwIfNoEntry: false });
        if (!targetStat) continue;
        if (targetStat.isDirectory()) {
          walkDir(entryPath);
        } else if (targetStat.isFile() && ESM_WATCHED_EXTENSIONS.has(path.extname(name))) {
          hash.update(`f:${entryPath}:${targetStat.dev}:${targetStat.ino}:${targetStat.size}:${targetStat.mtimeNs}\n`);
        }
        continue;
      }

      if (lstat.isDirectory()) {
        walkDir(entryPath);
      } else if (lstat.isFile() && ESM_WATCHED_EXTENSIONS.has(path.extname(name))) {
        hash.update(`f:${entryPath}:${lstat.dev}:${lstat.ino}:${lstat.size}:${lstat.mtimeNs}\n`);
      }
    }
  };

  walkDir(cwd);
  walkDir(path.dirname(modPath));
  try {
    walkDir(path.dirname(fs.realpathSync(modPath)));
  } catch {
    // Ignore unresolvable realpath; modStat already verified existence.
  }

  return hash.digest('hex');
}

export async function runWarmPythonCli(
  executable: string,
  args: readonly string[],
  options: {
    readonly cwd: string;
    readonly stdinText?: string;
    readonly env?: NodeJS.ProcessEnv;
    readonly timeoutMs: number;
  },
): Promise<WarmCliResult | null> {
  if (!isWarmPoolEnabled()) return null;
  if (!PYTHON_COMMAND_RE.test(path.basename(executable))) return null;
  const scriptArg = args[0];
  if (!scriptArg || !scriptArg.endsWith('.py')) return null;
  const scriptPath = path.resolve(options.cwd, scriptArg);
  const scriptStat = fs.statSync(scriptPath, { bigint: true, throwIfNoEntry: false });
  if (!scriptStat) return null;
  const scriptStamp = `${scriptStat.ino}:${scriptStat.size}:${scriptStat.mtimeNs}`;

  const env = resolveEnvMap(options.env);
  const key = `py\0${executable}\0${options.cwd}\0${scriptPath}\0${env.PYTHONPATH ?? ''}`;
  ensureExitHook();
  const worker = pythonPool.getOrCreate(key, executable, ['-u', '-c', PYTHON_BOOTSTRAP], env, scriptStamp);
  if (!worker) return null;

  try {
    const line = await worker.send(
      {
        script: scriptPath,
        args: args.slice(1),
        cwd: options.cwd,
        env: envToStrings(env),
        stdin_text: options.stdinText ?? '',
      },
      options.timeoutMs,
    );
    const parsed = JSON.parse(line) as { exit_code?: unknown; stdout?: unknown; stderr?: unknown };
    if (typeof parsed.exit_code !== 'number') {
      throw new Error('Invalid warm Python worker response.');
    }
    return {
      exitCode: parsed.exit_code,
      stdout: typeof parsed.stdout === 'string' ? parsed.stdout.slice(0, MAX_STDOUT_BYTES) : '',
      stderr: typeof parsed.stderr === 'string' ? parsed.stderr.slice(0, MAX_STDERR_BYTES) : '',
    };
  } catch (err) {
    if (err instanceof DaemonRpcError && err.errorCode === 'ENTRYPOINT_TIMEOUT') {
      throw err;
    }
    void worker.dispose('SIGKILL');
    return null;
  }
}

export async function runWarmEsmCall(
  modPath: string,
  exportName: string,
  payload: unknown,
  options: {
    readonly cwd: string;
    readonly env?: NodeJS.ProcessEnv;
    readonly timeoutMs: number;
  },
): Promise<{ handled: true; value: unknown } | { handled: false }> {
  if (!isWarmPoolEnabled()) return { handled: false };
  const currentTreeStamp = computeEsmTreeStamp(modPath, options.cwd);
  if (!currentTreeStamp) return { handled: false };

  const env = resolveEnvMap(options.env);
  const key = `esm\0${process.execPath}\0${options.cwd}\0${env.NODE_PATH ?? ''}`;
  ensureExitHook();
  const worker = esmPool.getOrCreate(
    key,
    process.execPath,
    ['--input-type=module', '-e', NODE_ESM_BOOTSTRAP],
    env,
    currentTreeStamp,
  );
  if (!worker) return { handled: false };

  let line: string;
  try {
    line = await worker.send(
      {
        modPath,
        exportName,
        cwd: options.cwd,
        env: envToStrings(env),
        payload: payload ?? {},
      },
      options.timeoutMs,
    );
  } catch (err) {
    if (err instanceof DaemonRpcError && err.errorCode === 'ENTRYPOINT_TIMEOUT') {
      throw err;
    }
    void worker.dispose('SIGKILL');
    return { handled: false };
  }

  let parsed: { ok?: unknown; json?: unknown; error?: unknown };
  try {
    parsed = JSON.parse(line) as { ok?: unknown; json?: unknown; error?: unknown };
  } catch {
    void worker.dispose('SIGKILL');
    return { handled: false };
  }

  if (parsed.ok === true && typeof parsed.json === 'string') {
    return { handled: true, value: JSON.parse(parsed.json) as unknown };
  }
  throw new DaemonRpcError(
    -32000,
    'ENTRYPOINT_FAILED',
    `ESM entrypoint '${modPath}#${exportName}' failed: ${typeof parsed.error === 'string' ? parsed.error : 'unknown error'}`,
  );
}

export async function disposeWarmContributionPools(): Promise<void> {
  await Promise.all([pythonPool.dispose(), esmPool.dispose()]);
}
